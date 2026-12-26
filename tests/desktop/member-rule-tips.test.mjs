// Hovering a Member's status explains its projection rule in plain English or pt-BR,
// unknown rules fall back to the raw id, and model/preview/unowned controls stay unchanged.
// Never pass a DOM node as actual or expected in any assertion.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { afterEach, test } from 'node:test'
import { pathToFileURL } from 'node:url'

import {
  PLUGIN_PATH,
  REPO,
  absent,
  button,
  cleanup,
  click,
  fakeGateway,
  member,
  memberRow,
  openPane,
  run,
  setup,
} from './harness.mjs'

const { MESSAGES } = await import(pathToFileURL(PLUGIN_PATH).href)

const liveEnvs = []
afterEach(async () => {
  await cleanup()
  for (const env of liveEnvs.splice(0)) env.unload()
})

// Complete expected bilingual rule table: all 11 OVERVIEW_RULES + FALLBACK_RULE (12 total).
const EXPECTED_RULES = {
  swarm_closed: {
    en: 'The Swarm is no longer active',
    'pt-BR': 'O Swarm não está mais ativo',
  },
  member_killed: {
    en: 'Retired from the Board; retiring does not stop a running subagent',
    'pt-BR': 'Retirado do Board; retirar não encerra um subagente em execução',
  },
  latest_post_done: {
    en: 'The latest post reports completion',
    'pt-BR': 'A última publicação informa que o trabalho foi concluído',
  },
  checkpoint_awaiting_review: {
    en: 'The Member stopped and its latest post is a [checkpoint]',
    'pt-BR': 'O Membro parou e a publicação mais recente dele é um [checkpoint]',
  },
  run_interrupted: { en: 'No sign of life since Hermes started again', 'pt-BR': 'Sem sinal de vida desde que o Hermes reiniciou' },
  run_unconfirmed: {
    en: 'The Run is open but has no recent post',
    'pt-BR': 'A execução está aberta, mas não há publicação recente',
  },
  run_active: {
    en: 'The Member is marked as running',
    'pt-BR': 'O Membro consta como em execução',
  },
  ended_with_unread: {
    en: 'The last Run ended with unread mentions',
    'pt-BR': 'A última execução terminou com menções não lidas',
  },
  stopped_with_unread_mentions: {
    en: 'The Member is stopped and has unread mentions',
    'pt-BR': 'O Membro está parado e tem menções não lidas',
  },
  unanswered_question: {
    en: 'No one has mentioned the Member since the question',
    'pt-BR': 'Ninguém mencionou o Membro desde a pergunta',
  },
  run_ended: {
    en: 'The last Run stopped and the latest post is not a [done] report',
    'pt-BR': 'A última execução parou e a publicação mais recente não é um relatório [done]',
  },
  not_dispatched: {
    en: 'The latest task was not dispatched',
    'pt-BR': 'A tarefa mais recente não foi enviada',
  },
  awaiting_start: {
    en: 'Waiting for the Member to start',
    'pt-BR': 'Aguardando o início do trabalho do Membro',
  },
}

const RUN_LABELS = {
  en: {
    planned: 'planned',
    starting: 'starting',
    running: 'running',
    stopped: 'stopped',
    killed: 'retired',
    unknown: 'unknown',
  },
  'pt-BR': {
    planned: 'planejado',
    starting: 'iniciando',
    running: 'em execução',
    stopped: 'parado',
    killed: 'retirado',
    unknown: 'desconhecido',
  },
}

function expectedTip(language, ruleText, runState) {
  const runWord = RUN_LABELS[language][runState] ?? runState
  return language === 'pt-BR' ? `Regra: ${ruleText} · Execução: ${runWord}` : `Rule: ${ruleText} · Run: ${runWord}`
}

// -- Python tuple extractor for swarm_board/core/projection.py ------------------------------------

const isIdentChar = (ch) => Boolean(ch && /[A-Za-z0-9_]/.test(ch))
const CLOSE_FOR = { '(': ')', '[': ']', '{': '}' }

/** Read one Python string literal at `start`, returning `{ end, value, plain }` or null. */
function readPythonString(source, start) {
  let i = start
  let prefix = ''
  while (i < source.length && /[rRuUbBfF]/.test(source[i]) && prefix.length < 2) {
    prefix += source[i]
    i += 1
  }
  const quote = source[i]
  if (quote !== '"' && quote !== "'") return null
  const triple = source.slice(i, i + 3) === quote.repeat(3)
  i += triple ? 3 : 1
  const lower = prefix.toLowerCase()
  const raw = lower.includes('r')
  const plain = !lower.includes('f') && !lower.includes('b')
  let out = ''
  while (i < source.length) {
    if (triple && source.slice(i, i + 3) === quote.repeat(3)) {
      return { end: i + 3, value: plain ? out : null, plain }
    }
    if (!triple && source[i] === quote) {
      return { end: i + 1, value: plain ? out : null, plain }
    }
    if (!triple && source[i] === '\n') {
      throw new Error(`unterminated Python string literal at offset ${start}`)
    }
    if (source[i] === '\\') {
      if (i + 1 >= source.length) throw new Error(`unterminated escape at offset ${i}`)
      if (raw) {
        out += source[i] + source[i + 1]
      } else {
        const next = source[i + 1]
        const escapes = { n: '\n', r: '\r', t: '\t', '\\': '\\', "'": "'", '"': '"' }
        out += Object.hasOwn(escapes, next) ? escapes[next] : next
      }
      i += 2
      continue
    }
    out += source[i]
    i += 1
  }
  throw new Error(`unterminated Python string literal at offset ${start}`)
}

function tryReadString(source, i) {
  const ch = source[i]
  if (ch === '"' || ch === "'") return readPythonString(source, i)
  if (!isIdentChar(source[i - 1]) && /[rRuUbBfF]/.test(ch)) return readPythonString(source, i)
  return null
}

/** Skip comments and whitespace from `pos` forward (outside strings). */
function skipSpaceAndComments(source, pos) {
  let i = pos
  while (i < source.length) {
    if (/\s/.test(source[i])) {
      i += 1
      continue
    }
    if (source[i] === '#') {
      const nl = source.indexOf('\n', i)
      i = nl === -1 ? source.length : nl + 1
      continue
    }
    if (source[i] === '\\' && source[i + 1] === '\n') {
      i += 2
      continue
    }
    break
  }
  return i
}

/** Return the index of the closing delimiter matching `source[openIndex]` (`(`, `[`, or `{`). */
function findMatchingClose(source, openIndex) {
  const open = source[openIndex]
  if (!Object.hasOwn(CLOSE_FOR, open)) {
    throw new Error(`expected opening delimiter at offset ${openIndex}, got ${JSON.stringify(open)}`)
  }
  const stack = [CLOSE_FOR[open]]
  let i = openIndex + 1
  while (i < source.length) {
    const ch = source[i]
    if (ch === '#') {
      const nl = source.indexOf('\n', i)
      i = nl === -1 ? source.length : nl + 1
      continue
    }
    const str = tryReadString(source, i)
    if (str) {
      i = str.end
      continue
    }
    if (Object.hasOwn(CLOSE_FOR, ch)) {
      stack.push(CLOSE_FOR[ch])
      i += 1
      continue
    }
    if (ch === ')' || ch === ']' || ch === '}') {
      const expected = stack.pop()
      if (ch !== expected) {
        throw new Error(`mismatched delimiter at offset ${i}: expected ${expected}, got ${ch}`)
      }
      if (stack.length === 0) return i
      i += 1
      continue
    }
    i += 1
  }
  throw new Error(`unclosed delimiter ${JSON.stringify(open)} at offset ${openIndex}`)
}

/** Remove comments (outside strings) and trim leading/trailing whitespace. */
function stripCommentsAndTrim(expr) {
  let out = ''
  let i = 0
  while (i < expr.length) {
    if (expr[i] === '#') {
      const nl = expr.indexOf('\n', i)
      if (nl === -1) break
      out += '\n'
      i = nl + 1
      continue
    }
    const str = tryReadString(expr, i)
    if (str) {
      out += expr.slice(i, str.end)
      i = str.end
      continue
    }
    out += expr[i]
    i += 1
  }
  return out.trim()
}

/** Split the inside of a Python tuple `(...)` by top-level commas; reject empty slots except trailing comma. */
function splitTopLevelTupleItems(inner, label) {
  const stack = []
  const rawParts = []
  let start = 0
  let i = 0
  while (i < inner.length) {
    const ch = inner[i]
    if (ch === '#') {
      const nl = inner.indexOf('\n', i)
      i = nl === -1 ? inner.length : nl + 1
      continue
    }
    const str = tryReadString(inner, i)
    if (str) {
      i = str.end
      continue
    }
    if (Object.hasOwn(CLOSE_FOR, ch)) {
      stack.push(CLOSE_FOR[ch])
      i += 1
      continue
    }
    if (ch === ')' || ch === ']' || ch === '}') {
      const expected = stack.pop()
      if (ch !== expected) {
        throw new Error(`${label}: mismatched delimiter ${ch} at offset ${i}`)
      }
      i += 1
      continue
    }
    if (ch === ',' && stack.length === 0) {
      rawParts.push(inner.slice(start, i))
      start = i + 1
    }
    i += 1
  }
  if (stack.length > 0) throw new Error(`${label}: unclosed delimiters ${stack.join('')}`)
  rawParts.push(inner.slice(start))
  if (rawParts.length > 1 && stripCommentsAndTrim(rawParts[rawParts.length - 1]) === '') {
    rawParts.pop()
  }
  const items = rawParts.map((part, idx) => {
    const cleaned = stripCommentsAndTrim(part)
    if (!cleaned) throw new Error(`${label}: empty tuple item at index ${idx}`)
    return cleaned
  })
  return items
}

/** Parse a Python string literal expression (allowing adjacent implicit string concatenation); fail hard otherwise. */
function parsePythonStringExpr(expr, label) {
  let i = skipSpaceAndComments(expr, 0)
  let out = ''
  let count = 0
  while (i < expr.length) {
    const str = tryReadString(expr, i)
    if (!str || !str.plain || str.value === null) {
      throw new Error(`${label}: expected plain string literal, got ${JSON.stringify(expr.slice(i, i + 40))}`)
    }
    out += str.value
    count += 1
    i = skipSpaceAndComments(expr, str.end)
  }
  if (count === 0) throw new Error(`${label}: missing string literal`)
  return out
}

/** Locate the single column-0 assignment `name [: Type] = (...)` outside strings/comments and return its inner text. */
function findTopLevelTupleBody(source, name) {
  const stack = []
  const matches = []
  let i = 0
  while (i < source.length) {
    const ch = source[i]
    if (ch === '#') {
      const nl = source.indexOf('\n', i)
      i = nl === -1 ? source.length : nl + 1
      continue
    }
    const str = tryReadString(source, i)
    if (str) {
      i = str.end
      continue
    }
    if (stack.length === 0 && (i === 0 || source[i - 1] === '\n')) {
      if (source.startsWith(name, i) && !isIdentChar(source[i + name.length])) {
        const afterName = skipSpaceAndComments(source, i + name.length)
        if (source[afterName] === ':' || (source[afterName] === '=' && source[afterName + 1] !== '=')) {
          matches.push(i)
        }
      }
    }
    if (Object.hasOwn(CLOSE_FOR, ch)) {
      stack.push(CLOSE_FOR[ch])
      i += 1
      continue
    }
    if (ch === ')' || ch === ']' || ch === '}') {
      stack.pop()
      i += 1
      continue
    }
    i += 1
  }
  if (matches.length !== 1) {
    throw new Error(`expected exactly 1 top-level ${name} assignment, found ${matches.length}`)
  }

  // Advance past optional type annotation (respecting nested brackets/strings) to the top-level `=`.
  let pos = matches[0] + name.length
  const annStack = []
  let eqPos = -1
  while (pos < source.length) {
    const ch = source[pos]
    if (ch === '#') {
      const nl = source.indexOf('\n', pos)
      pos = nl === -1 ? source.length : nl + 1
      continue
    }
    const str = tryReadString(source, pos)
    if (str) {
      pos = str.end
      continue
    }
    if (Object.hasOwn(CLOSE_FOR, ch)) {
      annStack.push(CLOSE_FOR[ch])
      pos += 1
      continue
    }
    if (ch === ')' || ch === ']' || ch === '}') {
      const expected = annStack.pop()
      if (ch !== expected) throw new Error(`${name}: mismatched delimiter ${ch} in annotation`)
      pos += 1
      continue
    }
    if (annStack.length === 0 && ch === '\n') {
      throw new Error(`${name}: reached newline before '='`)
    }
    if (annStack.length === 0 && ch === '=' && source[pos + 1] !== '=' && !/[!<>:]/.test(source[pos - 1] ?? '')) {
      eqPos = pos
      break
    }
    pos += 1
  }
  if (eqPos < 0) throw new Error(`${name}: missing '=' assignment`)
  const openPos = skipSpaceAndComments(source, eqPos + 1)
  if (source[openPos] !== '(') {
    throw new Error(`${name}: expected '(' tuple literal after '=', found ${JSON.stringify(source.slice(openPos, openPos + 20))}`)
  }
  const closePos = findMatchingClose(source, openPos)
  return source.slice(openPos + 1, closePos)
}

/** Enumerate every second tuple element of `OVERVIEW_RULES` and separately `FALLBACK_RULE` from projection.py. */
function extractProjectionRules(source) {
  const overviewBody = findTopLevelTupleBody(source, 'OVERVIEW_RULES')
  const entries = splitTopLevelTupleItems(overviewBody, 'OVERVIEW_RULES')
  if (entries.length === 0) throw new Error('OVERVIEW_RULES extracted 0 entries')

  const overviewRules = entries.map((entry, idx) => {
    const label = `OVERVIEW_RULES[${idx}]`
    if (!entry.startsWith('(') || findMatchingClose(entry, 0) !== entry.length - 1) {
      throw new Error(`${label}: expected a literal tuple, got ${JSON.stringify(entry.slice(0, 60))}`)
    }
    const fields = splitTopLevelTupleItems(entry.slice(1, -1), label)
    if (fields.length !== 3) {
      throw new Error(`${label}: expected 3-tuple (status, rule, predicate), got ${fields.length} elements`)
    }
    const status = parsePythonStringExpr(fields[0], `${label}[0]`)
    const rule = parsePythonStringExpr(fields[1], `${label}[1]`)
    if (!status) throw new Error(`${label}: empty status`)
    if (!rule) throw new Error(`${label}: empty rule id`)
    if (!fields[2]) throw new Error(`${label}: missing predicate`)
    return rule
  })

  const fallbackBody = findTopLevelTupleBody(source, 'FALLBACK_RULE')
  const fallbackFields = splitTopLevelTupleItems(fallbackBody, 'FALLBACK_RULE')
  if (fallbackFields.length !== 2) {
    throw new Error(`FALLBACK_RULE: expected 2-tuple (status, rule), got ${fallbackFields.length} elements`)
  }
  const fallbackStatus = parsePythonStringExpr(fallbackFields[0], 'FALLBACK_RULE[0]')
  const fallbackRule = parsePythonStringExpr(fallbackFields[1], 'FALLBACK_RULE[1]')
  if (!fallbackStatus) throw new Error('FALLBACK_RULE: empty status')
  if (!fallbackRule) throw new Error('FALLBACK_RULE: empty rule id')

  return { overviewRules, fallbackRule }
}

// -- DOM view helpers (return strings/booleans only; never pass DOM nodes to assert) --------------

async function openSwarmOverview(swarm, { language = 'en', gateway } = {}) {
  const env = await setup({ language, gateway, swarms: [{ id: 'sw1', title: 'Release checklist', ...swarm }] })
  liveEnvs.push(env)
  const pane = await openPane(env)
  await click(button(pane, /Release checklist/))
  await env.tick()
  return { env, pane }
}

async function switchToMembers(pane, language) {
  await click(button(pane, language === 'pt-BR' ? 'Membros' : 'Members'))
}

async function openMemberTranscript(pane, name) {
  const row = memberRow(pane, name)
  assert.equal(row !== null, true, `member row @${name} exists`)
  const btn = row.querySelector('button[data-member-control="transcript"]')
  assert.equal(btn !== null, true, `transcript button for @${name} exists`)
  await click(btn)
  const panel = pane.querySelector(`[data-transcript="${name}"]`)
  assert.equal(panel !== null, true, `transcript panel for @${name} opened`)
  return panel
}

function taskRowByTitle(root, title) {
  const titleEl = [...root.querySelectorAll('span[title]')].find((el) => el.getAttribute('title') === title) ?? null
  return titleEl?.parentElement?.parentElement ?? null
}

const leadStatusTip = (pane) =>
  pane.querySelector('[data-team-lead] [data-status]')?.closest('[data-tip]')?.getAttribute('data-tip') ?? null

const teamTileTip = (pane, name) =>
  pane.querySelector(`[data-team-tile="${name}"]`)?.closest('[data-tip]')?.getAttribute('data-tip') ?? null

const taskPillTip = (row) => row?.querySelector('[data-status]')?.closest('[data-tip]')?.getAttribute('data-tip') ?? null

const taskGlyphTip = (row) =>
  row?.querySelector('[data-tip] > span[tabindex="0"] > svg')?.closest('[data-tip]')?.getAttribute('data-tip') ?? null

const threadStateTip = (pane, threadId) =>
  pane.querySelector(`[data-thread-card="${threadId}"] [data-thread-state]`)?.closest('[data-tip]')?.getAttribute('data-tip') ?? null

const memberStatusTip = (pane, name) =>
  memberRow(pane, name)?.querySelector('[data-member-control="status"]')?.closest('[data-tip]')?.getAttribute('data-tip') ?? null

const memberModelTipText = (pane, name) =>
  memberRow(pane, name)?.querySelector('[data-member-model]')?.closest('[data-tip]')?.getAttribute('data-tip') ?? null

const transcriptStatusTip = (pane, name) =>
  pane.querySelector(`[data-transcript="${name}"] [data-status]`)?.closest('[data-tip]')?.getAttribute('data-tip') ?? null

const previewHasTitleWithoutTip = (container, text) => {
  const el = [...(container?.querySelectorAll('span[title]') ?? [])].find((node) => node.getAttribute('title') === text) ?? null
  return el !== null && el.closest('[data-tip]') === null
}

// -- 1. Projection rule enumeration & direct MESSAGES catalog verification ------------------------

test('the projection rule extractor handles multiline tuples, nested calls, comments, and fails hard on partial input', () => {
  const sample = [
    '"""Docstring mentioning OVERVIEW_RULES = (("fake", "ignored", fn),)"""',
    '# OVERVIEW_RULES = (("commented", "ignored", fn),)',
    'OVERVIEW_RULES: tuple[tuple[OverviewStatus, str, Callable[[_RuleInput], bool]], ...] = (',
    '    (',
    '        "idle",',
    "        'first_rule',",
    '        lambda r: helper(r.facts, (1, 2), key="a,b)#c"),',
    '    ),',
    '    # comment with ) and "quotes"',
    '    ("working", "second_rule", _predicate_fn),',
    ')',
    'FALLBACK_RULE: tuple[OverviewStatus, str] = ("queued", "fallback_rule")',
  ].join('\n')
  assert.deepEqual(extractProjectionRules(sample), {
    overviewRules: ['first_rule', 'second_rule'],
    fallbackRule: 'fallback_rule',
  })

  // Missing OVERVIEW_RULES fails hard.
  assert.throws(() => extractProjectionRules('FALLBACK_RULE = ("queued", "awaiting_start")'), /OVERVIEW_RULES/)
  // Missing FALLBACK_RULE fails hard.
  assert.throws(
    () => extractProjectionRules('OVERVIEW_RULES = (("working", "run_active", fn),)'),
    /FALLBACK_RULE/,
  )
  // Partial / non-tuple entry fails hard.
  assert.throws(
    () =>
      extractProjectionRules(
        'OVERVIEW_RULES = (("working", "run_active", fn), EXTRA_RULE)\nFALLBACK_RULE = ("queued", "awaiting_start")',
      ),
    /literal tuple/,
  )
  // Wrong tuple arity fails hard.
  assert.throws(
    () =>
      extractProjectionRules(
        'OVERVIEW_RULES = (("working", "run_active"),)\nFALLBACK_RULE = ("queued", "awaiting_start")',
      ),
    /3-tuple/,
  )
  // Dynamic non-string rule id fails hard.
  assert.throws(
    () =>
      extractProjectionRules(
        'OVERVIEW_RULES = (("working", RULE_CONST, fn),)\nFALLBACK_RULE = ("queued", "awaiting_start")',
      ),
    /plain string literal/,
  )
})

test('every rule in OVERVIEW_RULES and FALLBACK_RULE from projection.py has its own localized MESSAGES entry in en and pt-BR', () => {
  const projectionSource = readFileSync(path.join(REPO, 'swarm_board', 'core', 'projection.py'), 'utf8')
  const { overviewRules, fallbackRule } = extractProjectionRules(projectionSource)

  assert.equal(overviewRules.length, 12, `expected 12 OVERVIEW_RULES, extracted ${overviewRules.length}`)
  assert.equal(fallbackRule, 'awaiting_start')

  const enumerated = [...overviewRules, fallbackRule]
  assert.equal(new Set(enumerated).size, enumerated.length, 'enumerated rule ids are unique')
  assert.deepEqual([...enumerated].sort(), Object.keys(EXPECTED_RULES).sort(), 'enumerated ids match the 13-id set')

  // Inspect MESSAGES.en and MESSAGES['pt-BR'] directly so English fallback can never hide a missing pt-BR entry.
  const missingEn = []
  const missingPt = []
  const wrongEn = []
  const wrongPt = []
  for (const id of enumerated) {
    const key = `rule.${id}`
    const enOwn = Object.hasOwn(MESSAGES.en, key)
    const ptOwn = Object.hasOwn(MESSAGES['pt-BR'], key)
    if (!enOwn || typeof MESSAGES.en[key] !== 'string' || !MESSAGES.en[key].trim()) {
      missingEn.push(key)
    } else if (MESSAGES.en[key] !== EXPECTED_RULES[id].en) {
      wrongEn.push({ key, actual: MESSAGES.en[key], expected: EXPECTED_RULES[id].en })
    }
    if (!ptOwn || typeof MESSAGES['pt-BR'][key] !== 'string' || !MESSAGES['pt-BR'][key].trim()) {
      missingPt.push(key)
    } else if (MESSAGES['pt-BR'][key] !== EXPECTED_RULES[id]['pt-BR']) {
      wrongPt.push({ key, actual: MESSAGES['pt-BR'][key], expected: EXPECTED_RULES[id]['pt-BR'] })
    }
  }
  assert.deepEqual({ missingEn, missingPt }, { missingEn: [], missingPt: [] }, 'both catalogs own every rule.<id> key')
  assert.deepEqual({ wrongEn, wrongPt }, { wrongEn: [], wrongPt: [] }, 'both catalogs carry the approved phrases')

  for (const id of enumerated) {
    const key = `rule.${id}`
    assert.notEqual(MESSAGES.en[key], id, `en ${key} translates the raw id`)
    assert.notEqual(MESSAGES.en[key], key, `en ${key} is not the key itself`)
    assert.notEqual(MESSAGES['pt-BR'][key], id, `pt-BR ${key} translates the raw id`)
    assert.notEqual(MESSAGES['pt-BR'][key], key, `pt-BR ${key} is not the key itself`)
    assert.notEqual(MESSAGES['pt-BR'][key], MESSAGES.en[key], `pt-BR ${key} is localized rather than copied from en`)
  }

  // No stray rule.* keys outside OVERVIEW_RULES + FALLBACK_RULE and the two rules that only the pane has: a failed Run and
  // a REJECT that came after the Run, which it shows in place of the rule of the engine.
  const paneRules = ['run_failed', 'unread_reject']
  assert.ok(!paneRules.some((id) => enumerated.includes(id)))
  const expectedKeys = [...enumerated, ...paneRules].map((id) => `rule.${id}`).sort()
  assert.deepEqual(
    Object.keys(MESSAGES.en).filter((k) => k.startsWith('rule.')).sort(),
    expectedKeys,
  )
  assert.deepEqual(
    Object.keys(MESSAGES['pt-BR']).filter((k) => k.startsWith('rule.')).sort(),
    expectedKeys,
  )
})

// -- 2. run_active across Overview/Team, Members, TranscriptPanel; model & preview unchanged ------

for (const [language, modelExpected] of [
  ['en', 'Hermes reported example/model-fast-1 · Provider: provider-a · Effort: high'],
  ['pt-BR', 'O Hermes informou example/model-fast-1 · Provedor: provider-a · Esforço: high'],
]) {
  test(`${language}: hovering a Member with explicit rule run_active shows the translated phrase across Overview, Members, and TranscriptPanel without changing model tip or preview title`, async () => {
    const gateway = fakeGateway({ sessionId: 'lead-session' }).child('sa-impl', {
      rows: [{ role: 'assistant', text: 'Working on release steps', timestamp: 1_800_000_010 }],
      running: true,
    })
    const leadPreview = 'Coordinating release checklist'
    const workerPreview = 'Running schema checks'
    const { pane } = await openSwarmOverview(
      {
        plan: {
          goal: 'Verify release checklist',
          threads: [
            {
              title: 'Verification',
              tasks: [{ title: 'Check migration order', owner: 'impl-1' }],
            },
          ],
        },
        members: [
          member('coordinator', {
            role: 'coordinator',
            run_state: 'running',
            status: 'working',
            rule: 'run_active',
            last_post_seq: 1,
            last_post_preview: leadPreview,
          }),
          member('impl-1', {
            role: 'worker',
            run_state: 'running',
            status: 'working',
            rule: 'run_active',
            subagent_id: 'sa-impl',
            last_post_seq: 2,
            last_post_preview: workerPreview,
          }),
        ],
        runs: [
          run('impl-1', {
            subagent_id: 'sa-impl',
            requested_option: 'fast',
            model: 'example/model-fast-1',
            provider: 'provider-a',
            reasoning_effort: 'high',
          }),
        ],
        posts: [
          { author: 'coordinator', text: leadPreview },
          { author: 'impl-1', text: workerPreview },
        ],
      },
      { language, gateway },
    )

    const wantTip = expectedTip(language, EXPECTED_RULES.run_active[language], 'running')

    // Overview: Lead card status, worker Team tile, Running task glyph, Thread card driving owner.
    assert.equal(leadStatusTip(pane), wantTip, 'Overview Lead status tooltip')
    assert.equal(leadStatusTip(pane)?.includes('run_active'), false, 'Overview Lead tooltip hides raw id')
    assert.equal(teamTileTip(pane, 'impl-1'), `Worker · @impl-1 · ${wantTip} · ${workerPreview}`, 'Overview worker Team tile tooltip')

    const runningRow = pane.querySelector('[data-running-row]')
    assert.equal(runningRow !== null, true, 'Running row rendered')
    assert.equal(taskGlyphTip(runningRow), wantTip, 'Overview Running task glyph tooltip')

    assert.equal(threadStateTip(pane, 'thread-0'), wantTip, 'Overview Thread card driving owner tooltip')

    // Previews on Overview keep their own title attribute unchanged and carry no [data-tip].
    assert.equal(previewHasTitleWithoutTip(pane.querySelector('[data-team-lead]'), leadPreview), true, 'Lead preview title unchanged')
    assert.equal(previewHasTitleWithoutTip(runningRow, workerPreview), true, 'Running preview title unchanged')
    assert.equal(
      previewHasTitleWithoutTip(pane.querySelector('[data-thread-card="thread-0"]'), workerPreview),
      true,
      'Thread preview title unchanged',
    )

    // Members tab: Lead and worker status tips translated; model tip and preview title unchanged.
    await switchToMembers(pane, language)
    assert.equal(memberStatusTip(pane, 'coordinator'), wantTip, 'Members Lead status tooltip')
    assert.equal(memberStatusTip(pane, 'impl-1'), wantTip, 'Members worker status tooltip')
    assert.equal(memberModelTipText(pane, 'impl-1'), modelExpected, 'Members model tooltip unchanged')

    const memberPreviewEl = memberRow(pane, 'impl-1')?.querySelector('[data-last-post]') ?? null
    assert.equal(memberPreviewEl !== null, true, 'Members preview rendered')
    assert.equal(memberPreviewEl.getAttribute('title'), workerPreview, 'Members preview title unchanged')
    assert.equal(memberPreviewEl.closest('[data-tip]') === null, true, 'Members preview is not wrapped in Tip')

    // TranscriptPanel header: status tip translated identically.
    await openMemberTranscript(pane, 'impl-1')
    assert.equal(transcriptStatusTip(pane, 'impl-1'), wantTip, 'TranscriptPanel header status tooltip')
  })
}

// -- 3. awaiting_start, latest_post_done with open running Run, unowned tasks, and swarm_closed Lead

for (const language of ['en', 'pt-BR']) {
  test(`${language}: awaiting_start, latest_post_done with open running Run, and unowned tasks render exact tooltips across Overview, Members, and TranscriptPanel`, async () => {
    const gateway = fakeGateway({ sessionId: 'lead-session' })
      .child('sa-done-open', { rows: [{ role: 'assistant', text: 'Posted [done]' }], running: true })
    const { pane } = await openSwarmOverview(
      {
        plan: {
          goal: 'Release verification',
          threads: [
            {
              title: 'Mixed queued thread',
              tasks: [
                { title: 'Report finished work', owner: 'done-open' },
                { title: 'Wait for dispatch', owner: 'queued-1' },
              ],
            },
            {
              title: 'Unowned queued thread',
              tasks: [
                { title: 'Done piece', owner: 'done-open' },
                { title: 'Unassigned follow-up' },
              ],
            },
          ],
        },
        members: [
          member('coordinator', { role: 'coordinator', run_state: 'running', status: 'working', rule: 'run_active' }),
          member('done-open', {
            role: 'worker',
            run_state: 'running',
            status: 'done',
            rule: 'latest_post_done',
            subagent_id: 'sa-done-open',
            last_post_seq: 1,
            last_post_preview: '[done] Checklist complete',
          }),
          member('queued-1', {
            role: 'worker',
            run_state: 'planned',
            status: 'queued',
            rule: 'awaiting_start',
          }),
        ],
        runs: [run('done-open', { subagent_id: 'sa-done-open' })],
      },
      { language, gateway },
    )

    const wantAwaiting = expectedTip(language, EXPECTED_RULES.awaiting_start[language], 'planned')
    const wantDoneRunning = expectedTip(language, EXPECTED_RULES.latest_post_done[language], 'running')

    // Overview Team tiles.
    assert.equal(teamTileTip(pane, 'queued-1'), `Worker 2 · @queued-1 · ${wantAwaiting}`, 'Team tile awaiting_start tooltip')
    assert.equal(teamTileTip(pane, 'done-open'), `Worker 1 · @done-open · ${wantDoneRunning} · Checklist complete`, 'Team tile latest_post_done with running Run')

    // Thread cards: thread-0 is driven by queued-1 (not done-open); thread-1 has only unowned queued task -> no tooltip.
    assert.equal(threadStateTip(pane, 'thread-0'), wantAwaiting, 'Thread driving owner uses awaiting_start')
    assert.equal(threadStateTip(pane, 'thread-1'), null, 'Unowned-queued thread has no tooltip')

    // Progress disclosure: owned done/queued glyphs carry exact tooltips; unowned task has no tooltip.
    const progress = pane.querySelector('[data-overview-section="progress"]')
    await click(progress.querySelector('button[aria-expanded]'))
    const doneTaskRow = taskRowByTitle(progress, 'Report finished work')
    const queuedTaskRow = taskRowByTitle(progress, 'Wait for dispatch')
    const unownedTaskRow = taskRowByTitle(progress, 'Unassigned follow-up')
    assert.equal(doneTaskRow !== null && queuedTaskRow !== null && unownedTaskRow !== null, true)
    assert.equal(taskGlyphTip(doneTaskRow), wantDoneRunning, 'Progress done task glyph tip keeps running Run suffix')
    assert.equal(taskGlyphTip(queuedTaskRow), wantAwaiting, 'Progress queued task glyph tip')
    assert.equal(absent(unownedTaskRow, '[data-tip]'), true, 'Unowned task row has no tooltip')

    // Members tab and TranscriptPanel headers.
    await switchToMembers(pane, language)
    assert.equal(memberStatusTip(pane, 'queued-1'), wantAwaiting, 'Members awaiting_start tooltip')
    assert.equal(memberStatusTip(pane, 'done-open'), wantDoneRunning, 'Members latest_post_done (running) tooltip')

    await openMemberTranscript(pane, 'done-open')
    assert.equal(transcriptStatusTip(pane, 'done-open'), wantDoneRunning, 'TranscriptPanel latest_post_done (running)')
    await click(button(pane, language === 'pt-BR' ? 'Todos os Membros' : 'All Members'))

    await openMemberTranscript(pane, 'queued-1')
    assert.equal(transcriptStatusTip(pane, 'queued-1'), wantAwaiting, 'TranscriptPanel awaiting_start (planned)')
  })

  test(`${language}: swarm_closed Lead on closed and abandoned Swarms renders the translated phrase with running Run`, async () => {
    const wantClosedLead = expectedTip(language, EXPECTED_RULES.swarm_closed[language], 'running')
    for (const swarmState of ['closed', 'abandoned']) {
      const { env, pane } = await openSwarmOverview(
        {
          state: swarmState,
          members: [
            member('coordinator', {
              role: 'coordinator',
              run_state: 'running',
              status: 'idle',
              rule: 'swarm_closed',
            }),
            member('impl-1', {
              role: 'worker',
              run_state: 'stopped',
              status: 'done',
              rule: 'latest_post_done',
            }),
          ],
        },
        { language },
      )
      assert.equal(leadStatusTip(pane), wantClosedLead, `${swarmState} Overview Lead tooltip`)
      assert.equal(leadStatusTip(pane)?.includes('swarm_closed'), false, `${swarmState} Overview hides raw id`)

      await switchToMembers(pane, language)
      assert.equal(memberStatusTip(pane, 'coordinator'), wantClosedLead, `${swarmState} Members Lead tooltip`)

      await cleanup()
      env.unload()
      liveEnvs.pop()
    }
  })
}

// -- 4. All 12 known rules rendered through Members + Overview pills/glyphs in en and pt-BR -------

const ALL_RULE_CASES = [
  { name: 'coordinator', role: 'coordinator', status: 'idle', run_state: 'running', rule: 'swarm_closed', pill: false },
  { name: 'm-killed', role: 'worker', status: 'done', run_state: 'killed', rule: 'member_killed', killed_at: 1_800_000_050, pill: false },
  { name: 'm-done', role: 'worker', status: 'done', run_state: 'stopped', rule: 'latest_post_done', pill: false },
  { name: 'm-review', role: 'worker', status: 'review', run_state: 'stopped', rule: 'checkpoint_awaiting_review', pill: true },
  { name: 'm-unconf', role: 'worker', status: 'needs_attention', run_state: 'running', rule: 'run_unconfirmed', pill: true },
  { name: 'm-active', role: 'worker', status: 'working', run_state: 'running', rule: 'run_active', pill: false },
  { name: 'm-unread', role: 'worker', status: 'needs_attention', run_state: 'stopped', rule: 'ended_with_unread', pill: true },
  { name: 'm-stop-u', role: 'worker', status: 'needs_attention', run_state: 'stopped', rule: 'stopped_with_unread_mentions', pill: true },
  { name: 'm-quest', role: 'worker', status: 'needs_attention', run_state: 'stopped', rule: 'unanswered_question', pill: true },
  { name: 'm-ended', role: 'worker', status: 'idle', run_state: 'stopped', rule: 'run_ended', pill: true },
  { name: 'm-nodisp', role: 'worker', status: 'needs_attention', run_state: 'planned', rule: 'not_dispatched', pill: true },
  { name: 'm-await', role: 'worker', status: 'queued', run_state: 'planned', rule: 'awaiting_start', pill: false },
]

for (const language of ['en', 'pt-BR']) {
  test(`${language}: every one of the 12 known rules translates cleanly on Overview task pills/glyphs and Members rows`, async () => {
    const workerCases = ALL_RULE_CASES.filter((c) => c.name !== 'coordinator')
    const { pane } = await openSwarmOverview(
      {
        state: 'closed',
        plan: {
          goal: 'Check all 12 rules',
          threads: [
            {
              title: 'All rules',
              tasks: workerCases.map((c) => ({ title: `Task for ${c.rule}`, owner: c.name })),
            },
          ],
        },
        members: ALL_RULE_CASES.map((c) =>
          member(c.name, {
            role: c.role,
            status: c.status,
            run_state: c.run_state,
            rule: c.rule,
            ...(c.killed_at ? { killed_at: c.killed_at } : {}),
          }),
        ),
      },
      { language },
    )

    // Overview Lead card covers swarm_closed.
    assert.equal(
      leadStatusTip(pane),
      expectedTip(language, EXPECTED_RULES.swarm_closed[language], 'running'),
      'Overview Lead swarm_closed',
    )

    // Expand thread-0 to inspect every worker rule on its exact task status pill or glyph target.
    const threadCard = pane.querySelector('[data-thread-card="thread-0"]')
    assert.equal(threadCard !== null, true)
    assert.equal(threadCard.querySelector('button[aria-expanded]').getAttribute('aria-expanded'), 'true')
    for (const c of workerCases) {
      const row = taskRowByTitle(threadCard, `Task for ${c.rule}`)
      assert.equal(row !== null, true, `thread task row for ${c.rule}`)
      const actual = c.pill ? taskPillTip(row) : taskGlyphTip(row)
      const want = expectedTip(language, EXPECTED_RULES[c.rule][language], c.run_state)
      assert.equal(actual, want, `Overview ${c.rule} tooltip`)
      assert.equal(actual?.includes(c.rule), false, `Overview ${c.rule} hides raw id`)
    }

    // Members tab (including expanding the Retired group for member_killed).
    await switchToMembers(pane, language)
    const retiredToggle = pane.querySelector('[data-member-group="retired"] button[aria-expanded]')
    assert.equal(retiredToggle !== null, true, 'retired group toggle exists')
    await click(retiredToggle)
    for (const c of ALL_RULE_CASES) {
      const actual = memberStatusTip(pane, c.name)
      const want = expectedTip(language, EXPECTED_RULES[c.rule][language], c.run_state)
      assert.equal(actual, want, `Members ${c.rule} tooltip`)
      assert.equal(actual?.includes(c.rule), false, `Members ${c.rule} hides raw id`)
    }
  })
}

// -- 5. Unknown rule id fallback and nullish rule behavior in en and pt-BR ------------------------

for (const language of ['en', 'pt-BR']) {
  test(`${language}: an unknown rule id shows the raw id (never empty or rule.<id>) across Overview, Members, and TranscriptPanel, and nullish rules stay empty`, async () => {
    const gateway = fakeGateway({ sessionId: 'lead-session' }).child('sa-unk', {
      rows: [{ role: 'assistant', text: 'Working' }],
      running: false,
    })
    const { pane } = await openSwarmOverview(
      {
        plan: {
          goal: 'Unknown rule fallback',
          threads: [
            {
              title: 'Future engine',
              tasks: [
                { title: 'Custom review task', owner: 'm-unk-pill' },
                { title: 'Custom working task', owner: 'm-unk-glyph' },
                { title: 'Null rule task', owner: 'm-null' },
                { title: 'Undefined rule task', owner: 'm-undef' },
              ],
            },
          ],
        },
        members: [
          member('coordinator', {
            role: 'coordinator',
            run_state: 'running',
            status: 'working',
            rule: 'future_lead_rule',
          }),
          member('m-unk-pill', {
            role: 'worker',
            run_state: 'stopped',
            status: 'needs_attention',
            rule: 'future_custom_rule',
            subagent_id: 'sa-unk',
          }),
          member('m-unk-glyph', {
            role: 'worker',
            run_state: 'running',
            status: 'working',
            rule: 'another_unknown_rule',
          }),
          member('m-null', {
            role: 'worker',
            run_state: 'stopped',
            status: 'idle',
            rule: null,
          }),
          member('m-undef', {
            role: 'worker',
            run_state: 'stopped',
            status: 'idle',
            rule: undefined,
          }),
        ],
        runs: [run('m-unk-pill', { subagent_id: 'sa-unk' })],
      },
      { language, gateway },
    )

    const wantLead = expectedTip(language, 'future_lead_rule', 'running')
    const wantPill = expectedTip(language, 'future_custom_rule', 'stopped')
    const wantGlyph = expectedTip(language, 'another_unknown_rule', 'running')
    const wantEmpty = expectedTip(language, '', 'stopped')

    const actualLead = leadStatusTip(pane)
    const actualTilePill = teamTileTip(pane, 'm-unk-pill')
    const actualTileGlyph = teamTileTip(pane, 'm-unk-glyph')
    const actualThread = threadStateTip(pane, 'thread-0')

    assert.equal(actualLead, wantLead, 'Overview Lead unknown rule shows raw id')
    assert.equal(actualTilePill, `Worker 1 · @m-unk-pill · ${wantPill}`, 'Overview Team tile unknown rule shows raw id')
    assert.equal(actualTileGlyph, `Worker 2 · @m-unk-glyph · ${wantGlyph}`, 'Overview Team tile second unknown rule')
    assert.equal(teamTileTip(pane, 'm-null'), `Worker 3 · @m-null · ${wantEmpty}`, 'Overview Team tile null rule stays empty')
    assert.equal(teamTileTip(pane, 'm-undef'), `Worker 4 · @m-undef · ${wantEmpty}`, 'Overview Team tile undefined rule stays empty')
    assert.equal(actualThread, wantPill, 'Thread driving owner unknown rule shows raw id')

    const threadCard = pane.querySelector('[data-thread-card="thread-0"]')
    assert.equal(threadCard.querySelector('button[aria-expanded]').getAttribute('aria-expanded'), 'true')
    assert.equal(taskPillTip(taskRowByTitle(threadCard, 'Custom review task')), wantPill)
    assert.equal(taskGlyphTip(taskRowByTitle(threadCard, 'Custom working task')), wantGlyph)
    assert.equal(taskPillTip(taskRowByTitle(threadCard, 'Null rule task')), wantEmpty)
    assert.equal(taskPillTip(taskRowByTitle(threadCard, 'Undefined rule task')), wantEmpty)

    for (const tip of [actualLead, actualTilePill, actualTileGlyph, actualThread]) {
      assert.equal(tip?.includes('rule.') ?? true, false, `unknown tip must not expose catalog key prefix: ${tip}`)
    }

    await switchToMembers(pane, language)
    assert.equal(memberStatusTip(pane, 'coordinator'), wantLead, 'Members Lead unknown rule')
    assert.equal(memberStatusTip(pane, 'm-unk-pill'), wantPill, 'Members worker unknown rule')
    assert.equal(memberStatusTip(pane, 'm-unk-glyph'), wantGlyph, 'Members second unknown rule')
    assert.equal(memberStatusTip(pane, 'm-null'), wantEmpty, 'Members null rule stays empty')
    assert.equal(memberStatusTip(pane, 'm-undef'), wantEmpty, 'Members undefined rule stays empty')
    assert.equal(memberStatusTip(pane, 'm-null')?.includes('null'), false, 'null rule does not render literal null')
    assert.equal(memberStatusTip(pane, 'm-undef')?.includes('undefined'), false, 'undefined rule does not render literal undefined')
    assert.equal(memberStatusTip(pane, 'm-null')?.includes('rule.'), false, 'null rule does not render rule.null')
    assert.equal(memberStatusTip(pane, 'm-undef')?.includes('rule.'), false, 'undefined rule does not render rule.undefined')

    await openMemberTranscript(pane, 'm-unk-pill')
    const actualTranscript = transcriptStatusTip(pane, 'm-unk-pill')
    assert.equal(actualTranscript, wantPill, 'TranscriptPanel unknown rule shows raw id')
    assert.equal(actualTranscript?.includes('rule.') ?? true, false, 'TranscriptPanel unknown tip omits rule. prefix')
  })
}

// -- 6. Fix round 1 regression: full rendered hover for member_killed (rule + Run label) ----------

const FORBIDDEN_MEMBER_KILLED_TERMS = [
  ['force', /force/iu],
  ['stopped by', /stopped by/iu],
  ['à força', /à força/iu],
  ['encerrado', /encerrado/iu],
]

const EXPECTED_MEMBER_KILLED_FULL_HOVER = {
  en: 'Rule: Retired from the Board; retiring does not stop a running subagent · Run: retired',
  'pt-BR': 'Regra: Retirado do Board; retirar não encerra um subagente em execução · Execução: retirado',
}

test('member_killed full rendered hover never contains force, stopped by, à força, or encerrado in en or pt-BR', async () => {
  const observed = {}
  for (const language of ['en', 'pt-BR']) {
    const gateway = fakeGateway({ sessionId: 'lead-session' }).child('sa-retired', {
      rows: [{ role: 'assistant', text: 'Retired on Board only', timestamp: 1_800_000_040 }],
      running: false,
    })
    const { env, pane } = await openSwarmOverview(
      {
        plan: {
          goal: 'Verify retired Member hover',
          threads: [
            {
              title: 'Retired thread',
              tasks: [{ title: 'Retired task', owner: 'retired-1' }],
            },
          ],
        },
        members: [
          member('coordinator', {
            role: 'coordinator',
            run_state: 'running',
            status: 'working',
            rule: 'run_active',
          }),
          member('retired-1', {
            role: 'worker',
            run_state: 'killed',
            status: 'done',
            rule: 'member_killed',
            killed_at: 1_800_000_050,
            subagent_id: 'sa-retired',
            last_post_seq: 1,
          }),
        ],
        posts: [{ author: 'retired-1', text: 'Retired on Board' }],
        runs: [
          run('retired-1', {
            subagent_id: 'sa-retired',
            ended_at: 1_800_000_050,
            end_status: 'killed',
          }),
        ],
      },
      { language, gateway },
    )
    try {
      assert.equal(teamTileTip(pane, 'retired-1'), null, `${language}: retired-1 has no Overview Team tile`)
      const overviewThreadState = threadStateTip(pane, 'thread-0')

      const progress = pane.querySelector('[data-overview-section="progress"]')
      assert.equal(progress !== null, true, `${language}: progress section rendered`)
      await click(progress.querySelector('button[aria-expanded]'))
      const progressRow = taskRowByTitle(progress, 'Retired task')
      assert.equal(progressRow !== null, true, `${language}: progress row for retired-1 rendered`)
      const overviewProgressGlyph = taskGlyphTip(progressRow)

      const threadCard = pane.querySelector('[data-thread-card="thread-0"]')
      assert.equal(threadCard !== null, true, `${language}: thread card rendered`)
      await click(threadCard.querySelector('button[aria-expanded]'))
      const threadRow = taskRowByTitle(threadCard, 'Retired task')
      assert.equal(threadRow !== null, true, `${language}: thread task row for retired-1 rendered`)
      const overviewTaskGlyph = taskGlyphTip(threadRow)

      await switchToMembers(pane, language)
      const retiredToggle = pane.querySelector('[data-member-group="retired"] button[aria-expanded]')
      assert.equal(retiredToggle !== null, true, `${language}: retired group toggle rendered`)
      await click(retiredToggle)
      const membersRetiredRow = memberStatusTip(pane, 'retired-1')

      await openMemberTranscript(pane, 'retired-1')
      const transcriptHeader = transcriptStatusTip(pane, 'retired-1')

      observed[language] = {
        overviewTaskGlyph,
        overviewProgressGlyph,
        overviewThreadState,
        membersRetiredRow,
        transcriptHeader,
      }
    } finally {
      await cleanup()
      env.unload()
      const idx = liveEnvs.indexOf(env)
      if (idx >= 0) liveEnvs.splice(idx, 1)
    }
  }

  const forbiddenHits = []
  for (const [language, surfaces] of Object.entries(observed)) {
    for (const [surface, tip] of Object.entries(surfaces)) {
      assert.equal(typeof tip, 'string', `${language} ${surface} rendered a full data-tip string`)
      const matched = FORBIDDEN_MEMBER_KILLED_TERMS.filter(([, pattern]) => pattern.test(tip)).map(([term]) => term)
      if (matched.length > 0) {
        forbiddenHits.push(`${language} ${surface}: matched [${matched.join(', ')}] in ${JSON.stringify(tip)}`)
      }
    }
  }
  assert.deepEqual(forbiddenHits, [], 'member_killed full rendered hover must not contain forbidden phrases')

  assert.deepEqual(
    observed,
    {
      en: {
        overviewTaskGlyph: EXPECTED_MEMBER_KILLED_FULL_HOVER.en,
        overviewProgressGlyph: EXPECTED_MEMBER_KILLED_FULL_HOVER.en,
        overviewThreadState: EXPECTED_MEMBER_KILLED_FULL_HOVER.en,
        membersRetiredRow: EXPECTED_MEMBER_KILLED_FULL_HOVER.en,
        transcriptHeader: EXPECTED_MEMBER_KILLED_FULL_HOVER.en,
      },
      'pt-BR': {
        overviewTaskGlyph: EXPECTED_MEMBER_KILLED_FULL_HOVER['pt-BR'],
        overviewProgressGlyph: EXPECTED_MEMBER_KILLED_FULL_HOVER['pt-BR'],
        overviewThreadState: EXPECTED_MEMBER_KILLED_FULL_HOVER['pt-BR'],
        membersRetiredRow: EXPECTED_MEMBER_KILLED_FULL_HOVER['pt-BR'],
        transcriptHeader: EXPECTED_MEMBER_KILLED_FULL_HOVER['pt-BR'],
      },
    },
    'member_killed full rendered hover matches the approved copy across Overview, Members, and TranscriptPanel',
  )
})
