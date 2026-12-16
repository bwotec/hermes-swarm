// The done mark shows its tick across shells & themes, running dots use accent while
// done keeps success green via the done mark only, and a closed Swarm's Lead wears the neutral
// closed mark with no status dot (while active/abandoned Leads, retired Members, and attention
// dots stay intact).
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { afterEach, test } from 'node:test'
import { pathToFileURL } from 'node:url'

import {
  DESKTOP_DIR,
  DESKTOP_SRC,
  PLUGIN_PATH,
  act,
  button,
  cleanup,
  click,
  fakeGateway,
  member,
  memberRow,
  openPane,
  run,
  settle,
  setup,
  textOf,
} from './harness.mjs'

const plugin = await import(pathToFileURL(PLUGIN_PATH).href)
const { antMarkTone } = plugin

const T = 1_800_000_000
const ATTENTION = 'var(--portal-status-attention, var(--ui-status-warning))'

const cleanups = []
async function resetPanes() {
  await cleanup()
  for (const fn of cleanups.splice(0).reverse()) fn()
}
afterEach(resetPanes)

function req(root, selector) {
  const el = root.querySelector(selector)
  if (!el) throw new Error(`missing element: ${selector}`)
  return el
}

const poll = async (env) => {
  await act(async () => {
    const timer = env.liveIntervals().find((t) => t.ms !== 250)
    if (timer) await timer.fn()
  })
  await settle()
}

const ctrl = (pane, name) => req(pane, `[data-replay-control="${name}"]`)
const replayPos = (pane) => req(pane, '[data-graph-summary]').getAttribute('data-replay-position')

function setMemberCreatedAt(env, map) {
  const orig = env.backend.detail
  env.backend.detail = (swarm, query) => {
    const res = orig(swarm, query)
    if (res.members) res.members = res.members.map((m) => (m.name in map ? { ...m, created_at: map[m.name] } : m))
    return res
  }
}

async function openSwarmTab(spec, tabLabel, { language = 'en', gateway = null } = {}) {
  const env = await setup({ language, gateway, swarms: [{ id: 'sw1', title: 'Release checklist', ...spec }] })
  cleanups.push(() => env.unload())
  const pane = await openPane(env)
  await click(button(pane, /Release checklist/))
  await env.tick()
  if (tabLabel) await click(button(pane, tabLabel))
  return { env, pane }
}

// -- Real Desktop CSS & theme loader for AC 1 (redesigned vs Classic × light vs dark) ----------

const stripCssComments = (css) => css.replace(/\/\*[\s\S]*?\*\//g, '')

/** Extract custom-property rule blocks matching `selectors` from CSS source (unwrapping `@layer`). */
function extractCustomPropBlocks(css, selectorPred) {
  const clean = stripCssComments(css)
  const out = []
  let i = 0
  while (i < clean.length) {
    const open = clean.indexOf('{', i)
    if (open < 0) break
    const header = clean.slice(i, open).trim()
    let depth = 1
    let j = open + 1
    while (j < clean.length && depth > 0) {
      if (clean[j] === '{') depth += 1
      else if (clean[j] === '}') depth -= 1
      j += 1
    }
    const body = clean.slice(open + 1, j - 1)
    if (header.startsWith('@layer') || header.startsWith('@supports')) {
      out.push(...extractCustomPropBlocks(body, selectorPred))
    } else if (!header.startsWith('@') && selectorPred(header)) {
      const decls = body
        .split(';')
        .map((d) => d.trim())
        .filter((d) => /^--[\w-]+\s*:/.test(d))
      if (decls.length > 0) out.push(`${header} { ${decls.join('; ')}; }`)
    }
    i = j
  }
  return out
}

function readPortalCustomCss() {
  const portalSrc = readFileSync(path.join(DESKTOP_SRC, 'themes', 'portal.ts'), 'utf8')
  const match = portalSrc.match(/customCSS\s*:\s*`([\s\S]*?)`/)
  return match ? match[1] : ''
}

function readThemePaletteBlock(source, blockKey) {
  const re = new RegExp(`\\b${blockKey}\\s*:\\s*\\{([\\s\\S]*?)\\}`)
  const match = source.match(re)
  if (!match) return {}
  const pairs = {}
  for (const m of match[1].matchAll(/(\w+)\s*:\s*'([^']+)'/g)) pairs[m[1]] = m[2]
  return pairs
}

function loadDesktopThemeData() {
  const stylesCss = readFileSync(path.join(DESKTOP_SRC, 'styles.css'), 'utf8')
  const tokensDir = path.join(DESKTOP_SRC, 'app', 'redesign', 'tokens')
  const rawCss = readFileSync(path.join(tokensDir, 'raw.css'), 'utf8')
  const colorCss = readFileSync(path.join(tokensDir, 'color.css'), 'utf8')
  const bridgeCss = readFileSync(path.join(tokensDir, 'bridge.css'), 'utf8')
  const portalSrc = readFileSync(path.join(DESKTOP_SRC, 'themes', 'portal.ts'), 'utf8')

  const baseRules = extractCustomPropBlocks(stylesCss, (sel) => /^:root(\.dark)?$/.test(sel))
  const portalTokenRules = [rawCss, colorCss, bridgeCss].flatMap((src) =>
    extractCustomPropBlocks(
      src,
      (sel) =>
        /^:root\[data-shell='portal'\](:not\(\.dark\))?$/.test(sel) ||
        /^:root\[data-shell='portal'\]\s+body$/.test(sel),
    ),
  )
  const portalCustomRules = extractCustomPropBlocks(readPortalCustomCss(), (sel) => /^:root(\.dark)?$/.test(sel))

  const portalLight = readThemePaletteBlock(portalSrc, 'colors')
  const portalDark = readThemePaletteBlock(portalSrc, 'darkColors')

  // Classic default theme (`nous`): read from installed apps/shared when present, matching applyTheme().
  const sharedPresetsPath = path.resolve(DESKTOP_DIR, '..', 'shared', 'src', 'theme-presets.ts')
  let nousLight = {
    background: '#ffffff',
    foreground: '#1f2328',
    card: '#f6f8fa',
    popover: '#ffffff',
    primary: '#0053fd',
    primaryForeground: '#ffffff',
    midground: '#0053fd',
    midgroundForeground: '#ffffff',
    destructiveForeground: '#ffffff',
  }
  let nousDark = {
    background: '#0d1117',
    foreground: '#e6edf3',
    card: '#010409',
    popover: '#161b22',
    primary: '#4a84fe',
    primaryForeground: '#161616',
    midground: '#4a84fe',
    midgroundForeground: '#161616',
    destructiveForeground: '#ffffff',
  }
  if (existsSync(sharedPresetsPath)) {
    const sharedSrc = readFileSync(sharedPresetsPath, 'utf8')
    const nousIdx = sharedSrc.indexOf('nous: {')
    if (nousIdx >= 0) {
      const slice = sharedSrc.slice(nousIdx, nousIdx + 3500)
      nousLight = { ...nousLight, ...readThemePaletteBlock(slice, 'colors') }
      nousDark = { ...nousDark, ...readThemePaletteBlock(slice, 'darkColors') }
    }
  }

  // `applyTheme()` in themes/context.tsx harmonizes `#10b981` toward midground at 0.25 and writes `--ui-success` on :root.
  const seedsFor = (c, isDark, uiSuccess) => ({
    '--theme-foreground': c.foreground,
    '--theme-primary': c.primary,
    '--theme-midground': c.midground ?? c.ring ?? c.primary,
    '--theme-background-seed': c.background,
    '--theme-card-seed': c.card,
    '--theme-elevated-seed': c.popover,
    '--theme-mix-chrome': isDark ? '74%' : '92%',
    '--theme-mix-card': isDark ? '38%' : '22%',
    '--theme-mix-elevated': isDark ? '46%' : '28%',
    '--dt-primary-foreground': c.primaryForeground,
    '--dt-midground-foreground': c.midgroundForeground ?? (isDark ? '#161616' : '#ffffff'),
    '--dt-primary-solid-foreground': '#fcfcfc',
    '--dt-destructive-foreground': c.destructiveForeground ?? '#ffffff',
    '--ui-success': uiSuccess,
  })

  return {
    baseCssText: [...baseRules, ...portalTokenRules].join('\n'),
    portalCssText: portalCustomRules.join('\n'),
    modes: [
      { id: 'redesigned-light', shell: 'portal', dark: false, seeds: seedsFor(portalLight, false, '#00b4b0') },
      { id: 'redesigned-dark', shell: 'portal', dark: true, seeds: seedsFor(portalDark, true, '#00b4b0') },
      { id: 'classic-light', shell: null, dark: false, seeds: seedsFor(nousLight, false, '#00b5aa') },
      { id: 'classic-dark', shell: null, dark: true, seeds: seedsFor(nousDark, true, '#00b5ab') },
    ],
  }
}

const DESKTOP_THEME_DATA = loadDesktopThemeData()

/** Apply one real Hermes Desktop shell + light/dark theme to the document, run `fn`, and restore cleanly. */
function withDesktopTheme(mode, fn) {
  const root = document.documentElement
  const prevShell = root.getAttribute('data-shell')
  const prevDark = root.classList.contains('dark')
  const prevInline = new Map()
  for (const key of Object.keys(mode.seeds)) prevInline.set(key, root.style.getPropertyValue(key))

  const baseStyle = document.createElement('style')
  baseStyle.textContent = DESKTOP_THEME_DATA.baseCssText
  document.head.appendChild(baseStyle)

  let portalStyle = null
  if (mode.shell === 'portal') {
    root.setAttribute('data-shell', 'portal')
    portalStyle = document.createElement('style')
    portalStyle.textContent = DESKTOP_THEME_DATA.portalCssText
    document.head.appendChild(portalStyle)
  } else {
    root.removeAttribute('data-shell')
  }
  root.classList.toggle('dark', mode.dark)
  for (const [k, v] of Object.entries(mode.seeds)) root.style.setProperty(k, v)

  try {
    return fn()
  } finally {
    baseStyle.remove()
    portalStyle?.remove()
    if (prevShell === null) root.removeAttribute('data-shell')
    else root.setAttribute('data-shell', prevShell)
    root.classList.toggle('dark', prevDark)
    for (const [key, prev] of prevInline) {
      if (prev) root.style.setProperty(key, prev)
      else root.style.removeProperty(key)
    }
  }
}

// -- CSS colour evaluator (var() + nested color-mix(in srgb, ...) + hex/rgb/rgba/color(srgb)) --

function splitTopLevelCommas(expr) {
  const parts = []
  let depth = 0
  let start = 0
  for (let i = 0; i < expr.length; i += 1) {
    const ch = expr[i]
    if (ch === '(') depth += 1
    else if (ch === ')') depth -= 1
    else if (ch === ',' && depth === 0) {
      parts.push(expr.slice(start, i).trim())
      start = i + 1
    }
  }
  parts.push(expr.slice(start).trim())
  return parts
}

function readCustomProp(el, name) {
  let cur = el
  while (cur && cur.nodeType === 1) {
    const val = window.getComputedStyle(cur).getPropertyValue(name).trim()
    if (val) return val
    cur = cur.parentElement
  }
  return ''
}

function parseHexRgba(str) {
  const m = /^#([0-9a-f]{3,8})$/i.exec(str)
  if (!m) return null
  const hex = m[1]
  if (hex.length === 3 || hex.length === 4) {
    const r = parseInt(hex[0] + hex[0], 16)
    const g = parseInt(hex[1] + hex[1], 16)
    const b = parseInt(hex[2] + hex[2], 16)
    const a = hex.length === 4 ? parseInt(hex[3] + hex[3], 16) / 255 : 1
    return [r, g, b, a]
  }
  if (hex.length === 6 || hex.length === 8) {
    const r = parseInt(hex.slice(0, 2), 16)
    const g = parseInt(hex.slice(2, 4), 16)
    const b = parseInt(hex.slice(4, 6), 16)
    const a = hex.length === 8 ? parseInt(hex.slice(6, 8), 16) / 255 : 1
    return [r, g, b, a]
  }
  return null
}

function parseRgbRgba(str) {
  const m = /^rgba?\(([^)]+)\)$/i.exec(str)
  if (!m) return null
  const raw = m[1].trim()
  const parts = raw.includes(',')
    ? raw.split(',').map((s) => s.trim())
    : raw
        .replace('/', ' ')
        .split(/\s+/)
        .filter(Boolean)
  if (parts.length < 3 || parts.length > 4) return null
  const r = Number(parts[0])
  const g = Number(parts[1])
  const b = Number(parts[2])
  const a = parts.length === 4 ? (parts[3].endsWith('%') ? parseFloat(parts[3]) / 100 : Number(parts[3])) : 1
  if (![r, g, b, a].every(Number.isFinite)) return null
  return [r, g, b, a]
}

function parseColorSrgb(str) {
  const m = /^color\(\s*srgb\s+([^)]+)\)$/i.exec(str)
  if (!m) return null
  const parts = m[1].trim().replace('/', ' ').split(/\s+/).filter(Boolean)
  if (parts.length < 3 || parts.length > 4) return null
  const r = Number(parts[0]) * 255
  const g = Number(parts[1]) * 255
  const b = Number(parts[2]) * 255
  const a = parts.length === 4 ? (parts[3].endsWith('%') ? parseFloat(parts[3]) / 100 : Number(parts[3])) : 1
  if (![r, g, b, a].every(Number.isFinite)) return null
  return [r, g, b, a]
}

function splitTopLevelSpaces(expr) {
  const parts = []
  let depth = 0
  let start = -1
  for (let i = 0; i < expr.length; i += 1) {
    const ch = expr[i]
    if (ch === '(') {
      if (start < 0) start = i
      depth += 1
    } else if (ch === ')') {
      depth -= 1
    } else if (/\s/.test(ch) && depth === 0) {
      if (start >= 0) {
        parts.push(expr.slice(start, i))
        start = -1
      }
    } else if (start < 0) {
      start = i
    }
  }
  if (start >= 0) parts.push(expr.slice(start))
  return parts
}

function resolveCssPct(expr, el, seen = new Set()) {
  const s = expr.trim()
  const direct = /^(\d+(?:\.\d+)?)%$/.exec(s)
  if (direct) return Number(direct[1]) / 100
  if (/^var\(/i.test(s) && s.endsWith(')')) {
    const parts = splitTopLevelCommas(s.slice(4, -1).trim())
    const varName = parts[0]
    const fallback = parts.length > 1 ? parts.slice(1).join(', ').trim() : ''
    if (!seen.has(varName)) {
      const nextSeen = new Set(seen)
      nextSeen.add(varName)
      const val = readCustomProp(el, varName)
      if (val) {
        const pct = resolveCssPct(val, el, nextSeen)
        if (pct !== null) return pct
      }
    }
    return fallback ? resolveCssPct(fallback, el, seen) : null
  }
  return null
}

function parseMixPart(raw, el, seen) {
  const tokens = splitTopLevelSpaces(raw.trim())
  if (tokens.length === 2) {
    const pctEnd = resolveCssPct(tokens[1], el, seen)
    if (pctEnd !== null) {
      const color = resolveCssColor(tokens[0], el, seen)
      return color ? { color, pct: pctEnd } : null
    }
    const pctStart = resolveCssPct(tokens[0], el, seen)
    if (pctStart !== null) {
      const color = resolveCssColor(tokens[1], el, seen)
      return color ? { color, pct: pctStart } : null
    }
  }
  const color = resolveCssColor(raw, el, seen)
  return color ? { color, pct: null } : null
}

function resolveCssColor(expr, el, seen = new Set()) {
  if (typeof expr !== 'string') return null
  const s = expr.trim()
  if (!s || s === 'none') return null
  if (s.toLowerCase() === 'transparent') return [0, 0, 0, 0]

  const hex = parseHexRgba(s)
  if (hex) return hex
  const rgb = parseRgbRgba(s)
  if (rgb) return rgb
  const srgb = parseColorSrgb(s)
  if (srgb) return srgb

  if (/^var\(/i.test(s) && s.endsWith(')')) {
    const inner = s.slice(4, -1).trim()
    const parts = splitTopLevelCommas(inner)
    const varName = parts[0]
    const fallback = parts.length > 1 ? parts.slice(1).join(', ').trim() : ''
    if (!seen.has(varName)) {
      const nextSeen = new Set(seen)
      nextSeen.add(varName)
      const val = readCustomProp(el, varName)
      if (val) {
        const resolved = resolveCssColor(val, el, nextSeen)
        if (resolved) return resolved
      }
    }
    return fallback ? resolveCssColor(fallback, el, seen) : null
  }

  if (/^color-mix\(/i.test(s) && s.endsWith(')')) {
    const inner = s.slice('color-mix('.length, -1).trim()
    const parts = splitTopLevelCommas(inner)
    if (parts.length !== 3 || !/^in\s+srgb$/i.test(parts[0])) return null
    const left = parseMixPart(parts[1], el, seen)
    const right = parseMixPart(parts[2], el, seen)
    if (!left || !right) return null
    let p1 = left.pct
    let p2 = right.pct
    if (p1 === null && p2 === null) {
      p1 = 0.5
      p2 = 0.5
    } else if (p1 === null) {
      p1 = 1 - p2
    } else if (p2 === null) {
      p2 = 1 - p1
    }
    const sum = p1 + p2
    if (sum <= 0) return null
    const alphaMul = sum < 1 ? sum : 1
    p1 /= sum
    p2 /= sum
    const [r1, g1, b1, a1] = left.color
    const [r2, g2, b2, a2] = right.color
    const a = p1 * a1 + p2 * a2
    if (a <= 0) return [0, 0, 0, 0]
    const r = (p1 * r1 * a1 + p2 * r2 * a2) / a
    const g = (p1 * g1 * a1 + p2 * g2 * a2) / a
    const b = (p1 * b1 * a1 + p2 * b2 * a2) / a
    return [r, g, b, a * alphaMul]
  }

  return null
}

function compositeOver(fg, bg) {
  const [fr, fgG, fb, fa] = fg
  const [br, bgG, bb, ba] = bg
  const outA = fa + ba * (1 - fa)
  if (outA <= 0) return [0, 0, 0, 0]
  return [
    (fr * fa + br * ba * (1 - fa)) / outA,
    (fgG * fa + bgG * ba * (1 - fa)) / outA,
    (fb * fa + bb * ba * (1 - fa)) / outA,
    outA,
  ]
}

function relativeLuminance([r, g, b]) {
  const chan = (c) => {
    const s = Math.max(0, Math.min(255, c)) / 255
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4
  }
  return 0.2126 * chan(r) + 0.7152 * chan(g) + 0.0722 * chan(b)
}

function contrastRatio(c1, c2) {
  const l1 = relativeLuminance(c1)
  const l2 = relativeLuminance(c2)
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05)
}

const rgbKey = ([r, g, b]) => `${Math.round(r)},${Math.round(g)},${Math.round(b)}`

// -- Behavioral DOM inspection helpers (always return plain scalars, never DOM nodes to assert) -

/** Find the overlay completion/closed mark SVG inside `[data-ant]` (distinct from the sprite SVG). */
function findMarkSvg(antEl) {
  if (!antEl) return null
  return (
    antEl.querySelector('svg[data-ant-done-mark], svg[data-ant-closed-mark], svg[data-ant-mark]') ??
    [...antEl.querySelectorAll('svg')].find((svg) => svg.getAttribute('viewBox') === '0 0 16 16') ??
    null
  )
}

function markElements(markSvg) {
  if (!markSvg) return { halo: null, disc: null, tick: null }
  const circles = [...markSvg.querySelectorAll('circle')].sort(
    (a, b) => Number(b.getAttribute('r') ?? 0) - Number(a.getAttribute('r') ?? 0),
  )
  const halo = circles.length >= 2 ? circles[0] : null
  const disc = circles.length >= 2 ? circles[1] : (circles[0] ?? null)
  const tick =
    [...markSvg.querySelectorAll('path, polyline')].find((p) => {
      const raw = p.getAttribute('d') ?? p.getAttribute('points') ?? ''
      const nums = raw.match(/-?\d+(?:\.\d+)?/g)?.map(Number) ?? []
      if (nums.length < 6) return false
      const [x0, y0, x1, y1, x2, y2] = nums
      return x1 > x0 && y1 > y0 && x2 > x1 && y2 < y1
    }) ?? null
  return { halo, disc, tick }
}

function inspectMark(antEl) {
  if (!antEl) return { present: false, hasDoneAttr: false, hasClosedAttr: false, svgCount: 0 }
  const svgs = [...antEl.querySelectorAll('svg')]
  const mark = findMarkSvg(antEl)
  if (!mark) return { present: false, hasDoneAttr: false, hasClosedAttr: false, svgCount: svgs.length }
  const { disc, tick } = markElements(mark)
  return {
    present: true,
    hasDoneAttr: mark.hasAttribute('data-ant-done-mark'),
    hasClosedAttr: mark.hasAttribute('data-ant-closed-mark'),
    svgCount: svgs.length,
    ariaHidden: mark.getAttribute('aria-hidden'),
    pointerEvents: mark.style.pointerEvents,
    width: mark.style.width || mark.getAttribute('width') || '',
    height: mark.style.height || mark.getAttribute('height') || '',
    discStyleFill: disc?.style.fill ?? '',
    tickStyleStroke: tick?.style.stroke ?? '',
    tickPathD: tick?.getAttribute('d') ?? '',
  }
}

/** Find a small circular status dot sibling inside the Ant's tile container, returning its background or null. */
function tileDotBg(container) {
  const ant = container?.querySelector('[data-ant]')
  const wrap = ant?.parentElement
  if (!wrap) return null
  const dot = [...wrap.children].find(
    (child) => child !== ant && child.getAttribute('aria-hidden') === 'true' && child.style.borderRadius === '50%',
  )
  return dot ? dot.style.background : null
}

/** Find the Overview Team non-circular `!` attention badge inside the Ant's tile container. */
function tileAttnBang(container) {
  const ant = container?.querySelector('[data-ant]')
  const wrap = ant?.parentElement
  if (!wrap) return null
  const bang = [...wrap.children].find(
    (child) =>
      child !== ant &&
      child.hasAttribute('data-needs-you') &&
      child.getAttribute('aria-hidden') === 'true' &&
      child.style.borderRadius !== '50%',
  )
  return bang ? { text: textOf(bang), background: bang.style.background } : null
}

/** Assert the rendered mark's tick stroke & disc fill resolve to distinct opaque/visible colours in all 4 modes. */
function assertMarkComputedColoursInAllModes(antEl, expectedDiscToken, label) {
  const mark = findMarkSvg(antEl)
  assert.equal(mark !== null, true, `${label}: mark SVG is rendered`)
  const { halo, disc, tick } = markElements(mark)
  assert.equal(disc !== null, true, `${label}: disc circle is rendered`)
  assert.equal(tick !== null, true, `${label}: angled tick path is rendered`)

  for (const mode of DESKTOP_THEME_DATA.modes) {
    withDesktopTheme(mode, () => {
      const computedTickStroke = window.getComputedStyle(tick).stroke
      const computedDiscFill = window.getComputedStyle(disc).fill
      const computedHaloFill = halo ? window.getComputedStyle(halo).fill : ''

      assert.notEqual(computedTickStroke, '', `${label} (${mode.id}): computed tick stroke is non-empty`)
      assert.notEqual(computedTickStroke, 'none', `${label} (${mode.id}): computed tick stroke is not none`)
      assert.notEqual(computedTickStroke, 'transparent', `${label} (${mode.id}): computed tick stroke is not transparent`)
      assert.notEqual(computedTickStroke, 'rgba(0, 0, 0, 0)', `${label} (${mode.id}): computed tick stroke is not transparent rgba(0, 0, 0, 0)`)

      const tickRgba = resolveCssColor(computedTickStroke, tick)
      const discRgba = resolveCssColor(computedDiscFill, disc)
      const haloRgba = halo
        ? (resolveCssColor(computedHaloFill, halo) ?? resolveCssColor(halo.getAttribute('fill') ?? '', halo))
        : null

      assert.equal(tickRgba !== null, true, `${label} (${mode.id}): tick stroke '${computedTickStroke}' resolves to RGBA`)
      assert.equal(discRgba !== null, true, `${label} (${mode.id}): disc fill '${computedDiscFill}' resolves to RGBA`)
      assert.equal(tickRgba[3], 1, `${label} (${mode.id}): tick stroke is solid (alpha === 1, got ${tickRgba[3]})`)
      assert.equal(discRgba[3] > 0, true, `${label} (${mode.id}): disc fill is non-transparent`)

      // Composite semi-transparent discs (e.g. redesign-dark --ui-success 60% / --ui-text-secondary 70%) over the halo.
      const effectiveDisc = discRgba[3] < 1 && haloRgba ? compositeOver(discRgba, haloRgba) : discRgba
      assert.notEqual(
        rgbKey(tickRgba),
        rgbKey(discRgba),
        `${label} (${mode.id}): tick stroke RGB (${rgbKey(tickRgba)}) differs from disc RGB (${rgbKey(discRgba)})`,
      )
      assert.notEqual(
        rgbKey(tickRgba),
        rgbKey(effectiveDisc),
        `${label} (${mode.id}): tick stroke RGB (${rgbKey(tickRgba)}) differs from composited disc RGB (${rgbKey(effectiveDisc)})`,
      )
      const ratio = contrastRatio(tickRgba, effectiveDisc)
      assert.equal(
        ratio >= 3.0,
        true,
        `${label} (${mode.id}): tick vs disc contrast (${ratio.toFixed(2)}:1) is >= 3.0:1`,
      )
    })
  }

  // Presentation-attribute-only `var(...)` is ignored by jsdom getComputedStyle and older SVG parsers:
  // colours must be applied via inline CSS `style` alongside matching presentation attrs.
  assert.equal(disc.style.fill, expectedDiscToken, `${label}: disc sets inline style.fill to ${expectedDiscToken}`)
  assert.equal(disc.getAttribute('fill'), expectedDiscToken, `${label}: disc keeps matching fill attr ${expectedDiscToken}`)
  assert.equal(tick.style.stroke.length > 0, true, `${label}: tick sets inline style.stroke`)
  assert.equal(tick.getAttribute('stroke'), tick.style.stroke, `${label}: tick keeps matching stroke attr`)
}

// -- AC 1: Done mark tick visibility across redesigned & Classic × light & dark ----------------

test('AC 1: done mark sets style colours and computes a solid tick stroke differing from the disc fill in redesigned and Classic shells, light and dark (standard 16px and compact 12px)', async () => {
  const members = [
    member('coordinator', { role: 'coordinator', status: 'working', run_state: 'running' }),
    member('impl-1', { status: 'done', run_state: 'stopped', rule: 'latest_post_done', last_post_seq: 1 }),
    member('editor', { status: 'working', run_state: 'running', rule: 'run_active' }),
    member('verifier', { status: 'queued', run_state: 'planned', rule: 'awaiting_start' }),
  ]
  const plan = {
    goal: 'Release checklist',
    threads: [
      { title: 'Build', tasks: [{ title: 'Core', owner: 'impl-1' }] },
      { title: 'Edit', tasks: [{ title: 'Docs', owner: 'editor' }] },
      { title: 'Verify', tasks: [{ title: 'Checks', owner: 'verifier' }] },
    ],
  }
  const posts = [{ author: 'impl-1', text: '@coordinator [done] ready' }]

  // Standard 16px mark in Overview Team strip.
  const { pane } = await openSwarmTab({ members, plan, posts }, null)
  const ovDoneAnt = req(pane, '[data-team-tile="impl-1"] [data-ant]')
  const ovInfo = inspectMark(ovDoneAnt)
  assert.equal(ovInfo.present, true, 'Overview Team done mark rendered')
  assert.equal(ovInfo.hasDoneAttr, true, 'Overview Team done mark carries data-ant-done-mark')
  assert.equal(ovInfo.width, '16px')
  assert.equal(ovInfo.height, '16px')
  assert.equal(ovInfo.ariaHidden, 'true')
  assert.equal(ovInfo.pointerEvents, 'none')
  assertMarkComputedColoursInAllModes(ovDoneAnt, 'var(--ui-green)', 'standard 16px done mark')

  // Compact 12px mark in mid-band Graph Colony (3 threads at 380 px).
  await click(button(pane, 'Graph'))
  const colonyDoneAnt = req(pane, '[data-colony-ant="impl-1"] [data-ant]')
  const cmpInfo = inspectMark(colonyDoneAnt)
  assert.equal(cmpInfo.present, true, 'compact Colony done mark rendered')
  assert.equal(cmpInfo.width, '12px')
  assert.equal(cmpInfo.height, '12px')
  assertMarkComputedColoursInAllModes(colonyDoneAnt, 'var(--ui-green)', 'compact 12px done mark')
})

// -- AC 2 & AC 6: Working dots use var(--ui-accent); done shows green mark and no separate dot -

for (const [language, words] of [
  ['en', { members: 'Members', graph: 'Graph', working: 'Working', done: 'Done' }],
  ['pt-BR', { members: 'Membros', graph: 'Grafo', working: 'Trabalhando', done: 'Concluído' }],
]) {
  test(`AC 2 (${language}): working Member dot uses var(--ui-accent) in Overview Team, Members, TranscriptPanel, and Graph; done Member shows var(--ui-green) done mark with no separate dot`, async () => {
    const gateway = fakeGateway()
      .child('sa-work', { rows: [{ role: 'assistant', text: 'Working on retries', timestamp: T + 10 }], running: true })
      .child('sa-done', { rows: [{ role: 'assistant', text: 'Checklist finished', timestamp: T + 20 }], running: false })
    const members = [
      member('coordinator', { role: 'coordinator', status: 'working', run_state: 'running', rule: 'run_active' }),
      member('impl-1', { status: 'working', run_state: 'running', rule: 'run_active', subagent_id: 'sa-work' }),
      member('editor', { status: 'done', run_state: 'stopped', rule: 'latest_post_done', subagent_id: 'sa-done', last_post_seq: 1 }),
      member('verifier', { status: 'queued', run_state: 'planned', rule: 'awaiting_start' }),
    ]
    const runs = [
      run('impl-1', { subagent_id: 'sa-work', started_at: T + 1, ended_at: null }),
      run('editor', { subagent_id: 'sa-done', started_at: T + 1, ended_at: T + 20 }),
    ]
    const plan = {
      goal: 'Billing retries',
      threads: [
        { title: 'Retries', tasks: [{ title: 'Implement backoff', owner: 'impl-1' }] },
        { title: 'Docs', tasks: [{ title: 'Update guide', owner: 'editor' }] },
        { title: 'QA', tasks: [{ title: 'Run matrix', owner: 'verifier' }] },
      ],
    }
    const posts = [{ author: 'editor', text: '@coordinator [done] guide updated' }]

    const { pane } = await openSwarmTab({ members, runs, plan, posts }, null, { language, gateway })

    // 1. Overview Team strip: active Lead & working worker dots use var(--ui-accent); done worker has mark and no dot.
    const leadCard = req(pane, '[data-team-lead]')
    assert.equal(textOf(req(leadCard, '[data-status]')), words.working, `${language}: active Lead status word`)
    assert.equal(tileDotBg(leadCard), 'var(--ui-accent)', `${language}: active working Lead dot uses var(--ui-accent)`)
    assert.equal(inspectMark(req(leadCard, '[data-ant]')).present, false, `${language}: active Lead has no mark`)

    const workTile = req(pane, '[data-team-tile="impl-1"]')
    assert.equal(tileDotBg(workTile), 'var(--ui-accent)', `${language}: Overview Team working worker dot uses var(--ui-accent)`)
    assert.equal(inspectMark(req(workTile, '[data-ant]')).present, false, `${language}: working worker has no mark`)

    const doneTile = req(pane, '[data-team-tile="editor"]')
    const ovDoneMark = inspectMark(req(doneTile, '[data-ant]'))
    assert.equal(ovDoneMark.present, true, `${language}: Overview Team done worker shows done mark`)
    assert.equal(ovDoneMark.hasDoneAttr, true)
    assert.equal(ovDoneMark.discStyleFill, 'var(--ui-green)', `${language}: Overview Team done mark uses var(--ui-green)`)
    assert.equal(tileDotBg(doneTile), null, `${language}: Overview Team done worker has no separate status dot`)

    // 2. Members tab: working Lead & worker dots use var(--ui-accent); done worker has mark and no dot.
    await click(button(pane, words.members))
    const memLeadRow = memberRow(pane, 'coordinator')
    const memWorkRow = memberRow(pane, 'impl-1')
    const memDoneRow = memberRow(pane, 'editor')

    assert.equal(tileDotBg(memLeadRow), 'var(--ui-accent)', `${language}: Members working Lead dot uses var(--ui-accent)`)
    assert.equal(inspectMark(req(memLeadRow, '[data-ant]')).present, false)

    assert.equal(textOf(req(memWorkRow, '[data-status]')), words.working)
    assert.equal(tileDotBg(memWorkRow), 'var(--ui-accent)', `${language}: Members working worker dot uses var(--ui-accent)`)
    assert.equal(inspectMark(req(memWorkRow, '[data-ant]')).present, false)

    assert.equal(textOf(req(memDoneRow, '[data-status]')), words.done)
    const memDoneMark = inspectMark(req(memDoneRow, '[data-ant]'))
    assert.equal(memDoneMark.present, true, `${language}: Members done worker shows done mark`)
    assert.equal(memDoneMark.discStyleFill, 'var(--ui-green)')
    assert.equal(tileDotBg(memDoneRow), null, `${language}: Members done worker has no separate dot`)

    // TranscriptPanel shares MemberBadge: working keeps var(--ui-accent) tile dot & running notice dot; done keeps mark & no dot.
    await click(req(memWorkRow, '[data-member-control="transcript"]'))
    const workPanel = req(pane, '[data-transcript="impl-1"]')
    assert.equal(tileDotBg(workPanel), 'var(--ui-accent)', `${language}: TranscriptPanel working tile dot uses var(--ui-accent)`)
    const trRunDot = req(workPanel, '[data-transcript-state] span[aria-hidden="true"]')
    assert.equal(trRunDot.style.background, 'var(--ui-accent)', `${language}: TranscriptPanel running notice dot uses var(--ui-accent)`)
    await click(req(workPanel, 'button'))

    await click(req(memberRow(pane, 'editor'), '[data-member-control="transcript"]'))
    const donePanel = req(pane, '[data-transcript="editor"]')
    assert.equal(inspectMark(req(donePanel, '[data-ant]')).discStyleFill, 'var(--ui-green)')
    assert.equal(tileDotBg(donePanel), null, `${language}: TranscriptPanel done badge has no separate dot`)
    await click(req(donePanel, 'button'))

    // 3. Graph (Colony map & ColonyCard): done shows green mark & no dot; working has no green dot and uses accent.
    await click(button(pane, words.graph))
    const colDoneTile = req(pane, '[data-colony-ant="editor"]')
    assert.equal(inspectMark(req(colDoneTile, '[data-ant]')).discStyleFill, 'var(--ui-green)')
    assert.equal(tileDotBg(colDoneTile), null, `${language}: Colony done ant has no separate dot`)

    const colWorkTile = req(pane, '[data-colony-ant="impl-1"]')
    assert.equal(inspectMark(req(colWorkTile, '[data-ant]')).present, false)
    assert.equal(tileDotBg(colWorkTile), null, `${language}: Colony working ant has no green dot`)

    await click(req(pane, '[data-colony-cell-btn="thread-0"]'))
    const workCardRow = req(pane, '[data-colony-card-row="impl-1"]')
    assert.equal(inspectMark(req(workCardRow, '[data-ant]')).present, false)
    assert.equal(tileDotBg(workCardRow), null)
    assert.equal(workCardRow.lastElementChild.style.color, 'var(--ui-accent)', `${language}: ColonyCard working status uses accent`)

    await click(req(pane, '[data-colony-cell-btn="thread-1"]'))
    const doneCardRow = req(pane, '[data-colony-card-row="editor"]')
    assert.equal(inspectMark(req(doneCardRow, '[data-ant]')).discStyleFill, 'var(--ui-green)')
    assert.equal(tileDotBg(doneCardRow), null)
  })
}

test('AC 2 (Graph tally): Colony >18-thread tally working dot uses var(--ui-accent), done uses var(--ui-success), waiting uses ATTENTION', async () => {
  const workers = Array.from({ length: 19 }, (_, i) => {
    const name = `w-${i + 1}`
    if (i === 0) return member(name, { status: 'working', run_state: 'running', rule: 'run_active' })
    if (i === 1) return member(name, { status: 'needs_attention', run_state: 'stopped', waiting_on: ['coordinator'] })
    return member(name, { status: 'done', run_state: 'stopped', rule: 'latest_post_done' })
  })
  const plan = {
    goal: 'Many threads',
    threads: workers.map((w, i) => ({ title: `T${i + 1}`, tasks: [{ title: `Task ${i + 1}`, owner: w.name }] })),
  }
  const { pane } = await openSwarmTab(
    { members: [member('coordinator', { role: 'coordinator', status: 'working', run_state: 'running' }), ...workers], plan },
    'Graph',
  )
  const tally = req(pane, '[data-colony-tally]')
  const dots = [...tally.querySelectorAll('i[aria-hidden="true"]')].map((el) => ({
    label: textOf(el.parentElement),
    bg: el.style.background,
  }))
  const workingEntry = dots.find((d) => /working/i.test(d.label))
  const waitingEntry = dots.find((d) => /waiting/i.test(d.label))
  const doneEntry = dots.find((d) => /done/i.test(d.label))
  assert.equal(workingEntry?.bg ?? null, 'var(--ui-accent)', 'Graph tally working dot uses var(--ui-accent)')
  assert.equal(waitingEntry?.bg ?? null, ATTENTION, 'Graph tally waiting dot stays ATTENTION')
  assert.equal(doneEntry?.bg ?? null, 'var(--ui-success)', 'Graph tally done dot uses var(--ui-success)')
})

// -- AC 3 & AC 6: Closed Swarm Lead shows neutral closed mark and NO dot in Team, Members, Graph

for (const [language, words] of [
  [
    'en',
    {
      members: 'Members',
      graph: 'Graph',
      closed: 'Closed',
      leadClosed: 'Lead · Closed',
      stopped: 'Stopped',
    },
  ],
  [
    'pt-BR',
    {
      members: 'Membros',
      graph: 'Grafo',
      closed: 'Encerrado',
      leadClosed: 'Lead · Encerrado',
      stopped: 'Parado',
    },
  ],
]) {
  test(`AC 3 (${language}): closed Swarm Lead shows neutral closed mark (same tick shape, var(--ui-text-secondary) fill, same solid tick) and NO status dot in Team strip, Members, and Graph while keeping ${words.closed}`, async () => {
    const members = [
      member('coordinator', { role: 'coordinator', status: 'idle', run_state: 'running', rule: 'swarm_closed' }),
      member('impl-1', { status: 'done', run_state: 'stopped', rule: 'latest_post_done', last_post_seq: 1 }),
      member('editor', { status: 'done', run_state: 'stopped', rule: 'latest_post_done', last_post_seq: 2 }),
      member('verifier', { status: 'done', run_state: 'stopped', rule: 'latest_post_done', last_post_seq: 3 }),
      member('parked-1', { status: 'idle', run_state: 'stopped', rule: 'run_ended' }),
    ]
    const plan = {
      goal: 'Release checklist',
      threads: [
        { title: 'Build', tasks: [{ title: 'Ship core', owner: 'impl-1' }] },
        { title: 'Edit', tasks: [{ title: 'Polish docs', owner: 'editor' }] },
        { title: 'Verify', tasks: [{ title: 'Sign off', owner: 'verifier' }, { title: 'Follow up', owner: 'parked-1' }] },
      ],
    }
    const posts = [
      { author: 'impl-1', text: '@coordinator [done] core ready' },
      { author: 'editor', text: '@coordinator [done] docs ready' },
      { author: 'verifier', text: '@coordinator [done] verified' },
      { kind: 'system', author: 'system', text: '[done] Swarm closed: checklist complete.' },
    ]

    const { pane } = await openSwarmTab({ state: 'closed', members, plan, posts }, null, { language })

    // Reference done worker mark in Team strip (16px) to compare exact tick shape & solid tick stroke.
    const teamDoneAnt = req(pane, '[data-team-tile="impl-1"] [data-ant]')
    const teamDoneInfo = inspectMark(teamDoneAnt)
    assert.equal(teamDoneInfo.present, true, `${language}: closed Team done worker has done mark`)

    // 1. Overview Team strip: closed Lead has neutral closed mark, NO status dot, and keeps Closed / Encerrado.
    const leadCard = req(pane, '[data-team-lead]')
    const teamLeadAnt = req(leadCard, '[data-ant]')
    const teamLeadInfo = inspectMark(teamLeadAnt)
    assert.equal(teamLeadAnt.getAttribute('data-ant-pose'), 'still', `${language}: closed Team Lead pose still`)
    assert.equal(teamLeadInfo.present, true, `${language}: closed Team Lead renders closed mark`)
    assert.equal(teamLeadInfo.hasClosedAttr, true, `${language}: closed Team Lead mark carries data-ant-closed-mark`)
    assert.equal(teamLeadInfo.hasDoneAttr, false, `${language}: closed Team Lead mark does not carry data-ant-done-mark`)
    assert.equal(teamLeadInfo.width, '16px', `${language}: closed Team Lead mark is 16px`)
    assert.equal(teamLeadInfo.tickPathD, teamDoneInfo.tickPathD, `${language}: closed mark uses the exact same tick shape as done mark`)
    assert.equal(teamLeadInfo.discStyleFill, 'var(--ui-text-secondary)', `${language}: closed mark disc uses secondary ink token`)
    assert.equal(teamDoneInfo.discStyleFill, 'var(--ui-green)', `${language}: done worker disc uses var(--ui-green)`)
    assert.notEqual(teamLeadInfo.discStyleFill, 'var(--ui-green)', `${language}: closed mark disc is neutral, not var(--ui-green)`)
    assert.equal(teamLeadInfo.tickStyleStroke, teamDoneInfo.tickStyleStroke, `${language}: closed mark uses the same solid tick stroke as done mark`)
    assert.equal(tileDotBg(leadCard), null, `${language}: closed Team Lead shows NO status dot`)
    assert.equal(textOf(req(leadCard, '[data-status]')), words.closed, `${language}: word ${words.closed} stays on closed Team Lead`)
    assertMarkComputedColoursInAllModes(teamLeadAnt, 'var(--ui-text-secondary)', `${language} closed Team Lead mark`)

    // Control: non-done parked worker on closed Swarm still gets neither mark nor dot.
    const parkedTile = req(pane, '[data-team-tile="parked-1"]')
    assert.equal(inspectMark(req(parkedTile, '[data-ant]')).present, false, `${language}: closed parked worker has no mark`)
    assert.equal(tileDotBg(parkedTile), null, `${language}: closed parked worker has no dot`)

    // 2. Members tab: closed Lead shows neutral closed mark, NO status dot, and keeps Lead · Closed / Lead · Encerrado.
    await click(button(pane, words.members))
    const memLeadRow = memberRow(pane, 'coordinator')
    const memLeadAnt = req(memLeadRow, '[data-ant]')
    const memLeadInfo = inspectMark(memLeadAnt)
    assert.equal(memLeadInfo.present, true, `${language}: closed Members Lead renders closed mark`)
    assert.equal(memLeadInfo.hasClosedAttr, true, `${language}: closed Members Lead carries data-ant-closed-mark`)
    assert.equal(memLeadInfo.hasDoneAttr, false, `${language}: closed Members Lead omits data-ant-done-mark`)
    assert.equal(memLeadInfo.tickPathD, teamDoneInfo.tickPathD, `${language}: Members closed mark keeps exact tick shape`)
    assert.equal(memLeadInfo.discStyleFill, 'var(--ui-text-secondary)', `${language}: Members closed mark uses secondary ink`)
    assert.equal(memLeadInfo.tickStyleStroke, teamDoneInfo.tickStyleStroke)
    assert.equal(tileDotBg(memLeadRow), null, `${language}: closed Members Lead has NO status dot`)
    assert.equal(textOf(req(memLeadRow, '[data-status]')), words.leadClosed, `${language}: Members Lead keeps ${words.leadClosed}`)

    // Non-done parked worker in Members still gets no mark.
    assert.equal(inspectMark(req(memberRow(pane, 'parked-1'), '[data-ant]')).present, false)

    // 3. Graph (Colony map + hub ColonyCard): closed Lead shows neutral closed mark & NO status dot, keeps Closed / Encerrado.
    await click(button(pane, words.graph))
    const colLeadBtn = req(pane, '[data-colony-ant="coordinator"]')
    const colLeadAnt = req(colLeadBtn, '[data-ant]')
    const colLeadInfo = inspectMark(colLeadAnt)
    assert.equal(colLeadInfo.present, true, `${language}: closed Graph Lead renders closed mark`)
    assert.equal(colLeadInfo.hasClosedAttr, true, `${language}: closed Graph Lead carries data-ant-closed-mark`)
    assert.equal(colLeadInfo.hasDoneAttr, false, `${language}: closed Graph Lead omits data-ant-done-mark`)
    assert.equal(colLeadInfo.tickPathD, teamDoneInfo.tickPathD, `${language}: Graph closed mark keeps exact tick shape`)
    assert.equal(colLeadInfo.discStyleFill, 'var(--ui-text-secondary)', `${language}: Graph closed mark uses secondary ink`)
    assert.equal(colLeadInfo.tickStyleStroke, teamDoneInfo.tickStyleStroke)
    assertMarkComputedColoursInAllModes(colLeadAnt, 'var(--ui-text-secondary)', `${language} compact closed Graph Lead mark`)
    assert.equal(tileDotBg(colLeadBtn), null, `${language}: closed Graph Lead has NO status dot`)
    assert.equal(
      (colLeadBtn.getAttribute('aria-label') ?? '').includes(words.closed),
      true,
      `${language}: Graph hub accessible label keeps ${words.closed}`,
    )

    // Hub ColonyCard row also renders the closed Lead's neutral mark.
    await click(req(pane, '[data-colony-cell-btn="hub"]'))
    const hubCardAnt = req(pane, '[data-colony-card-row="coordinator"] [data-ant]')
    const hubCardInfo = inspectMark(hubCardAnt)
    assert.equal(hubCardInfo.present, true, `${language}: hub ColonyCard Lead renders closed mark`)
    assert.equal(hubCardInfo.hasClosedAttr, true, `${language}: hub ColonyCard Lead carries data-ant-closed-mark`)
    assert.equal(hubCardInfo.hasDoneAttr, false)
    assert.equal(hubCardInfo.discStyleFill, 'var(--ui-text-secondary)')
    assert.equal(hubCardInfo.tickPathD, teamDoneInfo.tickPathD)
  })
}

test('AC 3 (compact Graph hub & live close repaint): closed Swarm transitions from active Lead dot to neutral closed mark in Team and Colony (including compact 12px hub)', async () => {
  const workers = [
    member('impl-1', { status: 'done', run_state: 'stopped', rule: 'latest_post_done' }),
  ]
  const plan = { goal: 'Release checklist', threads: [{ title: 'Ship', tasks: [{ title: 'Done', owner: 'impl-1' }] }] }
  const { env, pane } = await openSwarmTab(
    {
      state: 'active',
      members: [member('coordinator', { role: 'coordinator', status: 'working', run_state: 'running', rule: 'run_active' }), ...workers],
      plan,
    },
    'Graph',
  )

  // Before close: active Lead on Colony hub has no mark.
  assert.equal(inspectMark(req(pane, '[data-colony-ant="coordinator"] [data-ant]')).present, false, 'active Colony hub Lead has no mark')

  // Transition Swarm to closed and poll: Colony hub must repaint with neutral closed mark (colonyKey invalidation).
  env.backend.setState('sw1', 'closed')
  env.backend.setMembers('sw1', [
    member('coordinator', { role: 'coordinator', status: 'idle', run_state: 'running', rule: 'swarm_closed' }),
    ...workers,
  ])
  await poll(env)
  const afterCloseHub = inspectMark(req(pane, '[data-colony-ant="coordinator"] [data-ant]'))
  assert.equal(afterCloseHub.present, true, 'live close repaints Colony hub with closed mark')
  assert.equal(afterCloseHub.hasClosedAttr, true, 'live close repaints Colony hub with data-ant-closed-mark')
  assert.equal(afterCloseHub.hasDoneAttr, false)
  assert.equal(afterCloseHub.discStyleFill, 'var(--ui-text-secondary)')

  // Compact 12px hub queen (19 threads at 210 px -> tiny band, R < 26 -> size: 'colony' 22x18 -> 12px compact closed mark).
  await resetPanes()
  const proto = window.HTMLElement.prototype
  const origClientWidth = Object.getOwnPropertyDescriptor(proto, 'clientWidth')
  Object.defineProperty(proto, 'clientWidth', {
    configurable: true,
    get() {
      return this?.hasAttribute?.('data-graph-tab') ? 210 : (origClientWidth?.get?.call(this) ?? 0)
    },
  })
  cleanups.push(() => {
    if (origClientWidth) Object.defineProperty(proto, 'clientWidth', origClientWidth)
    else delete proto.clientWidth
  })
  const manyWorkers = Array.from({ length: 19 }, (_, i) =>
    member(`w-${i + 1}`, { status: 'done', run_state: 'stopped', rule: 'latest_post_done' }),
  )
  const manyPlan = {
    goal: 'Large release',
    threads: manyWorkers.map((w, i) => ({ title: `T${i + 1}`, tasks: [{ title: `Step ${i + 1}`, owner: w.name }] })),
  }
  const { pane: tinyPane } = await openSwarmTab(
    {
      state: 'closed',
      members: [
        member('coordinator', { role: 'coordinator', status: 'idle', run_state: 'running', rule: 'swarm_closed' }),
        ...manyWorkers,
      ],
      plan: manyPlan,
    },
    'Graph',
  )
  const tinyMap = req(tinyPane, '[data-colony-map]')
  assert.equal(tinyMap.getAttribute('data-colony-band'), 'tiny', 'narrow 19-thread Colony renders in tiny band')
  assert.equal(Number(tinyMap.getAttribute('data-colony-radius')) < 26, true, 'narrow 19-thread Colony reaches R < 26 for compact hub')
  const tinyHubAnt = req(tinyPane, '[data-colony-ant="coordinator"] [data-ant]')
  const tinyHubInfo = inspectMark(tinyHubAnt)
  assert.equal(tinyHubInfo.present, true, 'compact tiny-band closed hub Lead renders closed mark')
  assert.equal(tinyHubInfo.hasClosedAttr, true, 'compact tiny-band closed hub Lead carries data-ant-closed-mark')
  assert.equal(tinyHubInfo.hasDoneAttr, false)
  assert.equal(tinyHubInfo.width, '12px', 'compact tiny-band closed hub Lead renders 12px mark')
  assert.equal(tinyHubInfo.discStyleFill, 'var(--ui-text-secondary)')
  assertMarkComputedColoursInAllModes(tinyHubAnt, 'var(--ui-text-secondary)', 'compact 12px closed Lead mark')
})

// -- AC 3 controls: active Lead keeps status dot; abandoned Swarm Lead gets NO closed mark -----

test('AC 3 controls: active idle Lead keeps its secondary status dot, active done Lead drops its separate status dot, and abandoned Swarm Lead shows NO closed mark despite rule=swarm_closed', async () => {
  // 1. Active Swarm with idle Lead keeps its grey (secondary) status dot and shows no mark.
  const { pane: idlePane } = await openSwarmTab(
    {
      state: 'active',
      members: [
        member('coordinator', { role: 'coordinator', status: 'idle', run_state: 'running', rule: 'run_ended' }),
        member('impl-1', { status: 'queued', run_state: 'planned', rule: 'awaiting_start' }),
      ],
    },
    null,
  )
  assert.equal(tileDotBg(req(idlePane, '[data-team-lead]')), 'var(--ui-text-secondary)', 'active idle Lead keeps secondary status dot')
  assert.equal(inspectMark(req(idlePane, '[data-team-lead] [data-ant]')).present, false, 'active idle Lead has no mark')
  await click(button(idlePane, 'Members'))
  assert.equal(inspectMark(req(memberRow(idlePane, 'coordinator'), '[data-ant]')).present, false)
  await click(button(idlePane, 'Graph'))
  assert.equal(inspectMark(req(idlePane, '[data-colony-ant="coordinator"] [data-ant]')).present, false)
  await resetPanes()

  // 2. Active Swarm with done Lead carries the green done mark and suppresses the separate status dot.
  const { pane: doneLeadPane } = await openSwarmTab(
    {
      state: 'active',
      members: [
        member('coordinator', { role: 'coordinator', status: 'done', run_state: 'running', rule: 'latest_post_done' }),
        member('impl-1', { status: 'done', run_state: 'stopped', rule: 'latest_post_done' }),
      ],
    },
    null,
  )
  const doneLeadCard = req(doneLeadPane, '[data-team-lead]')
  const doneLeadMark = inspectMark(req(doneLeadCard, '[data-ant]'))
  assert.equal(doneLeadMark.hasDoneAttr, true, 'active done Lead shows data-ant-done-mark')
  assert.equal(tileDotBg(doneLeadCard), null, 'active done Lead suppresses separate status dot')
  assert.equal(doneLeadMark.discStyleFill, 'var(--ui-green)')
  await resetPanes()

  // 3. Abandoned Swarm: backend also sets rule: 'swarm_closed', status: 'idle' — must NOT show closed mark!
  const abandonedMembers = [
    member('coordinator', { role: 'coordinator', status: 'idle', run_state: 'running', rule: 'swarm_closed' }),
    member('impl-1', { status: 'done', run_state: 'stopped', rule: 'latest_post_done' }),
  ]
  const { pane: abPane } = await openSwarmTab({ state: 'abandoned', members: abandonedMembers }, null)
  const abLead = req(abPane, '[data-team-lead]')
  assert.equal(textOf(req(abLead, '[data-status]')), 'Stopped', 'abandoned Lead keeps Stopped wording')
  assert.equal(inspectMark(req(abLead, '[data-ant]')).present, false, 'abandoned Lead has NO closed mark in Team strip')
  assert.equal(tileDotBg(abLead), 'var(--ui-text-secondary)', 'abandoned Lead keeps today grey dot in Team strip')

  await click(button(abPane, 'Members'))
  assert.equal(inspectMark(req(memberRow(abPane, 'coordinator'), '[data-ant]')).present, false, 'abandoned Lead has NO closed mark in Members')

  await click(button(abPane, 'Graph'))
  assert.equal(inspectMark(req(abPane, '[data-colony-ant="coordinator"] [data-ant]')).present, false, 'abandoned Lead has NO closed mark in Graph')
})

// -- AC 4: Retired Member shows neither done mark nor closed mark ------------------------------

test('AC 4: retired Member (and retired Lead on a closed Swarm) shows neither done mark nor closed mark across Members and Graph', async () => {
  const members = [
    member('coordinator', { role: 'coordinator', status: 'idle', run_state: 'running', rule: 'swarm_closed' }),
    member('impl-1', { status: 'done', run_state: 'stopped', rule: 'latest_post_done' }),
    member('old-1', { status: 'done', run_state: 'killed', rule: 'member_killed', killed_at: T + 30 }),
  ]
  const plan = {
    goal: 'Release checklist',
    threads: [{ title: 'Work', tasks: [{ title: 'Keep', owner: 'impl-1' }, { title: 'Retired', owner: 'old-1' }] }],
  }

  for (const swarmState of ['active', 'closed']) {
    const { pane } = await openSwarmTab({ state: swarmState, members, plan }, 'Members')
    const toggle = req(pane, '[data-member-group="retired"] button[aria-expanded]')
    await click(toggle)
    const retiredRow = memberRow(pane, 'old-1')
    const memRetAnt = req(retiredRow, '[data-ant]')
    assert.equal(memRetAnt.getAttribute('data-ant-pose'), 'retired', `${swarmState}: Members retired pose`)
    assert.equal(inspectMark(memRetAnt).present, false, `${swarmState}: Members retired shows neither mark`)
    assert.equal(inspectMark(memRetAnt).svgCount, 1, `${swarmState}: Members retired renders only sprite svg`)
    assert.equal(tileDotBg(retiredRow), null, `${swarmState}: Members retired has no status dot`)

    await click(button(pane, 'Graph'))
    const colRetAnt = req(pane, '[data-colony-ant="old-1"] [data-ant]')
    assert.equal(colRetAnt.getAttribute('data-ant-pose'), 'retired', `${swarmState}: Graph retired pose`)
    assert.equal(inspectMark(colRetAnt).present, false, `${swarmState}: Graph retired shows neither mark`)
    assert.equal(inspectMark(colRetAnt).svgCount, 1)

    await click(req(pane, '[data-colony-cell-btn="thread-0"]'))
    const cardRetAnt = req(pane, '[data-colony-card-row="old-1"] [data-ant]')
    assert.equal(inspectMark(cardRetAnt).present, false, `${swarmState}: ColonyCard retired shows neither mark`)
    assert.equal(inspectMark(cardRetAnt).svgCount, 1)
    await resetPanes()
  }

  // Edge case: even if the Lead itself is marked killed on a closed Swarm, retired wins and shows neither mark.
  const killedLeadMembers = [
    member('coordinator', { role: 'coordinator', status: 'idle', run_state: 'killed', rule: 'member_killed', killed_at: T + 40 }),
    member('impl-1', { status: 'done', run_state: 'stopped', rule: 'latest_post_done' }),
  ]
  const { pane: klPane } = await openSwarmTab({ state: 'closed', members: killedLeadMembers, plan }, null)
  assert.equal(inspectMark(req(klPane, '[data-team-lead] [data-ant]')).present, false, 'retired Lead on closed Swarm shows no mark in Team')
  await click(button(klPane, 'Members'))
  assert.equal(inspectMark(req(memberRow(klPane, 'coordinator'), '[data-ant]')).present, false, 'retired Lead on closed Swarm shows no mark in Members')
  await click(button(klPane, 'Graph'))
  assert.equal(inspectMark(req(klPane, '[data-colony-ant="coordinator"] [data-ant]')).present, false, 'retired Lead on closed Swarm shows no mark in Graph')
})

// -- AC 5: Attention dots and marks stay unchanged ---------------------------------------------

test('AC 5: attention dots and marks stay unchanged in Overview Team, Members, and TranscriptPanel', async () => {
  const gateway = fakeGateway().child('sa-attn', {
    rows: [{ role: 'assistant', text: 'Waiting for answer', timestamp: T + 15 }],
    running: false,
  })
  const members = [
    member('coordinator', { role: 'coordinator', status: 'needs_attention', run_state: 'running', rule: 'run_unconfirmed' }),
    member('verifier', {
      role: 'verifier',
      status: 'needs_attention',
      run_state: 'stopped',
      rule: 'ended_with_unread',
      waiting_on: ['coordinator'],
      subagent_id: 'sa-attn',
    }),
  ]
  const runs = [run('verifier', { subagent_id: 'sa-attn', started_at: T + 1, ended_at: T + 15, ended_with_unread: true })]

  const { pane } = await openSwarmTab({ members, runs }, null, { gateway })

  // Overview Team: attention Lead & worker keep non-circle `!` mark in ATTENTION, no done/closed mark.
  const leadBang = tileAttnBang(req(pane, '[data-team-lead]'))
  assert.deepEqual(leadBang, { text: '!', background: ATTENTION }, 'Overview Team attention Lead keeps ! badge in ATTENTION')
  assert.equal(inspectMark(req(pane, '[data-team-lead] [data-ant]')).present, false)

  const workerBang = tileAttnBang(req(pane, '[data-team-tile="verifier"]'))
  assert.deepEqual(workerBang, { text: '!', background: ATTENTION }, 'Overview Team attention worker keeps ! badge in ATTENTION')
  assert.equal(inspectMark(req(pane, '[data-team-tile="verifier"] [data-ant]')).present, false)

  // Members: attention Lead & worker keep circular tile dot in ATTENTION + ended-with-unread dot in ATTENTION.
  await click(button(pane, 'Members'))
  assert.equal(tileDotBg(memberRow(pane, 'coordinator')), ATTENTION, 'Members attention Lead dot stays ATTENTION')
  const verifierRow = memberRow(pane, 'verifier')
  assert.equal(tileDotBg(verifierRow), ATTENTION, 'Members attention worker dot stays ATTENTION')
  const unreadDot = req(verifierRow, '[data-ended-unread] span[aria-hidden="true"]')
  assert.equal(unreadDot.style.background, ATTENTION, 'Members ended-with-unread dot stays ATTENTION')

  // TranscriptPanel: attention worker header badge dot stays ATTENTION.
  await click(req(verifierRow, '[data-member-control="transcript"]'))
  assert.equal(tileDotBg(req(pane, '[data-transcript="verifier"]')), ATTENTION, 'TranscriptPanel attention dot stays ATTENTION')
})

// -- Closed Graph Replay shows neutral closed mark on non-retired Lead -------------------------

for (const [language, words] of [
  ['en', { graph: 'Graph', working: 'Working', closed: 'Closed' }],
  ['pt-BR', { graph: 'Grafo', working: 'Trabalhando', closed: 'Encerrado' }],
]) {
  test(`P1 closed Graph Replay (${language}): Lead has no closed mark at pre-close k=6, shows neutral closed mark and no dot at closed final frame k=7 on hub and ColonyCard while keeping Replay wording`, async () => {
    const members = [
      member('coordinator', { role: 'coordinator', status: 'idle', run_state: 'running', rule: 'swarm_closed' }),
      member('w-done', { status: 'done', run_state: 'stopped', rule: 'latest_post_done', last_post_seq: 3, last_post_preview: '@coordinator [done] built' }),
      member('w-park', { status: 'idle', run_state: 'stopped', rule: 'run_ended', last_post_seq: 2, last_post_preview: '@coordinator paused' }),
      member('w-plan', { status: 'queued', run_state: 'planned', rule: 'awaiting_start' }),
      member('w-sup', { status: 'idle', run_state: 'stopped', rule: 'run_ended', last_post_seq: 6, last_post_preview: 'Quoted "[done]" in notes' }),
      member('w-ret', { status: 'done', run_state: 'killed', rule: 'member_killed', killed_at: T + 35, last_post_seq: 4, last_post_preview: '@coordinator [done] before kill' }),
    ]
    const runs = [
      run('w-sup', { started_at: T + 5, ended_at: T + 15 }),
      run('w-park', { started_at: T + 5, ended_at: T + 15 }),
      run('w-done', { started_at: T + 5, ended_at: T + 25 }),
      run('w-ret', { started_at: T + 5, ended_at: T + 30 }),
      run('w-sup', { started_at: T + 25, ended_at: T + 45 }),
    ]
    const posts = [
      { author: 'w-sup', text: '@coordinator [done] pass 1' }, // k=1, T+10
      { author: 'w-park', text: '@coordinator paused' }, // k=2, T+12
      { author: 'w-done', text: '@coordinator [done] built' }, // k=3, T+20
      { author: 'w-ret', text: '@coordinator [done] before kill' }, // k=4, T+28
      { author: 'w-sup', text: '@coordinator continuing pass 2' }, // k=5, T+30
      { author: 'w-sup', text: '@coordinator Quoted "[done]" in notes' }, // k=6, T+40 (w-ret killed at T+35)
      { kind: 'system', author: 'system', text: 'Swarm closed.' }, // k=7, T+60 (closed final frame)
    ]
    const plan = {
      goal: 'Close cycle',
      threads: [
        { title: 'Done', tasks: [{ title: 'Ship', owner: 'w-done' }, { title: 'Retire', owner: 'w-ret' }] },
        { title: 'Other', tasks: [{ title: 'Park', owner: 'w-park' }, { title: 'Plan', owner: 'w-plan' }, { title: 'Super', owner: 'w-sup' }] },
      ],
    }

    const env = await setup({ language, swarms: [{ id: 'sw1', title: 'Release checklist', state: 'closed', members, runs, posts, plan }] })
    cleanups.push(() => env.unload())
    setMemberCreatedAt(env, { coordinator: T, 'w-done': T, 'w-park': T, 'w-plan': T, 'w-sup': T, 'w-ret': T })
    const sw = env.backend.swarm('sw1')
    sw.closed_at = T + 60
    const offsets = [10, 12, 20, 28, 30, 40, 60]
    sw.posts.forEach((p, i) => {
      p.created_at = T + offsets[i]
    })

    const pane = await openPane(env)
    await click(button(pane, /Release checklist/))
    await env.tick()
    await click(button(pane, words.graph))

    // Step Replay to pre-close frame k=6: Lead must have NO closed mark on hub or hub ColonyCard.
    await click(ctrl(pane, 'back'))
    assert.equal(replayPos(pane), '6', `${language}: Replay stepped to pre-close frame k=6`)
    const hubLeadK6 = inspectMark(req(pane, '[data-colony-ant="coordinator"] [data-ant]'))
    assert.equal(hubLeadK6.hasClosedAttr, false, `${language}: k=6 Colony hub Lead has no closed mark`)
    assert.equal(hubLeadK6.present, false, `${language}: k=6 Colony hub Lead has no mark`)

    await click(req(pane, '[data-colony-cell-btn="hub"]'))
    const cardLeadRowK6 = req(pane, '[data-colony-card-row="coordinator"]')
    const cardLeadK6 = inspectMark(req(cardLeadRowK6, '[data-ant]'))
    assert.equal(cardLeadK6.hasClosedAttr, false, `${language}: k=6 hub ColonyCard Lead has no closed mark`)
    assert.equal(cardLeadK6.present, false, `${language}: k=6 hub ColonyCard Lead has no mark`)
    assert.equal(textOf(cardLeadRowK6.lastElementChild), words.working, `${language}: k=6 hub ColonyCard keeps Replay wording`)

    // Pre-close controls: done worker keeps green done mark, parked & retired workers have no mark.
    assert.equal(inspectMark(req(pane, '[data-colony-ant="w-done"] [data-ant]')).hasDoneAttr, true, `${language}: k=6 w-done keeps done mark`)
    assert.equal(inspectMark(req(pane, '[data-colony-ant="w-park"] [data-ant]')).present, false, `${language}: k=6 w-park has no mark`)
    assert.equal(req(pane, '[data-colony-ant="w-ret"] [data-ant]').getAttribute('data-ant-pose'), 'retired', `${language}: k=6 w-ret is retired`)
    assert.equal(inspectMark(req(pane, '[data-colony-ant="w-ret"] [data-ant]')).present, false, `${language}: k=6 w-ret has no mark`)

    // Step Replay to closed final frame k=7: non-retired Lead shows neutral closed mark on BOTH hub and hub ColonyCard, keeping Replay wording.
    await click(ctrl(pane, 'forward'))
    assert.equal(replayPos(pane), '7', `${language}: Replay stepped to closed final frame k=7`)

    const doneRefK7 = inspectMark(req(pane, '[data-colony-ant="w-done"] [data-ant]'))
    assert.equal(doneRefK7.hasDoneAttr, true, `${language}: k=7 done worker keeps green done mark`)
    assert.equal(doneRefK7.discStyleFill, 'var(--ui-green)', `${language}: k=7 done worker disc stays var(--ui-green)`)

    const hubLeadBtnK7 = req(pane, '[data-colony-ant="coordinator"]')
    const hubLeadAntK7 = req(hubLeadBtnK7, '[data-ant]')
    const hubLeadK7 = inspectMark(hubLeadAntK7)
    assert.equal(hubLeadAntK7.getAttribute('data-ant-pose'), 'still', `${language}: k=7 Colony hub Lead pose is still`)
    assert.equal(hubLeadK7.present, true, `${language}: k=7 Colony hub Lead renders mark`)
    assert.equal(hubLeadK7.hasClosedAttr, true, `${language}: k=7 Colony hub Lead carries data-ant-closed-mark`)
    assert.equal(hubLeadK7.hasDoneAttr, false, `${language}: k=7 Colony hub Lead omits data-ant-done-mark`)
    assert.equal(hubLeadK7.discStyleFill, 'var(--ui-text-secondary)', `${language}: k=7 Colony hub Lead closed mark uses var(--ui-text-secondary)`)
    assert.equal(hubLeadK7.tickPathD, doneRefK7.tickPathD, `${language}: k=7 Colony hub Lead closed mark reuses exact angled tick path`)
    assert.equal(hubLeadK7.tickStyleStroke, doneRefK7.tickStyleStroke, `${language}: k=7 Colony hub Lead closed mark reuses solid tick stroke`)
    assert.equal(tileDotBg(hubLeadBtnK7), null, `${language}: k=7 Colony hub Lead has no status dot`)
    assert.equal(
      (hubLeadBtnK7.getAttribute('aria-label') ?? '').includes(words.working),
      true,
      `${language}: k=7 Colony hub Lead keeps Replay wording (${words.working})`,
    )
    assert.equal(
      (hubLeadBtnK7.getAttribute('aria-label') ?? '').includes(words.closed),
      false,
      `${language}: k=7 Colony hub Lead does not switch to live-only ${words.closed} label`,
    )
    assertMarkComputedColoursInAllModes(hubLeadAntK7, 'var(--ui-text-secondary)', `${language} k=7 Replay hub closed Lead mark`)

    const cardLeadRowK7 = req(pane, '[data-colony-card-row="coordinator"]')
    const cardLeadAntK7 = req(cardLeadRowK7, '[data-ant]')
    const cardLeadK7 = inspectMark(cardLeadAntK7)
    assert.equal(cardLeadAntK7.getAttribute('data-ant-pose'), 'still', `${language}: k=7 hub ColonyCard Lead pose is still`)
    assert.equal(cardLeadK7.present, true, `${language}: k=7 hub ColonyCard Lead renders mark`)
    assert.equal(cardLeadK7.hasClosedAttr, true, `${language}: k=7 hub ColonyCard Lead carries data-ant-closed-mark`)
    assert.equal(cardLeadK7.hasDoneAttr, false, `${language}: k=7 hub ColonyCard Lead omits data-ant-done-mark`)
    assert.equal(cardLeadK7.discStyleFill, 'var(--ui-text-secondary)', `${language}: k=7 hub ColonyCard Lead uses var(--ui-text-secondary)`)
    assert.equal(cardLeadK7.tickPathD, doneRefK7.tickPathD, `${language}: k=7 hub ColonyCard Lead reuses exact angled tick path`)
    assert.equal(cardLeadK7.tickStyleStroke, doneRefK7.tickStyleStroke, `${language}: k=7 hub ColonyCard Lead reuses solid tick stroke`)
    assert.equal(tileDotBg(cardLeadRowK7), null, `${language}: k=7 hub ColonyCard Lead has no status dot`)
    assert.equal(textOf(cardLeadRowK7.lastElementChild), words.working, `${language}: k=7 hub ColonyCard keeps Replay wording (${words.working})`)
    assert.notEqual(textOf(cardLeadRowK7.lastElementChild), words.closed, `${language}: k=7 hub ColonyCard omits live-only ${words.closed} label`)

    // Worker controls at k=7: parked stays unmarked; retired stays retired with neither mark.
    assert.equal(inspectMark(req(pane, '[data-colony-ant="w-park"] [data-ant]')).present, false, `${language}: k=7 w-park stays unmarked`)
    assert.equal(req(pane, '[data-colony-ant="w-ret"] [data-ant]').getAttribute('data-ant-pose'), 'retired', `${language}: k=7 w-ret stays retired`)
    assert.equal(inspectMark(req(pane, '[data-colony-ant="w-ret"] [data-ant]')).present, false, `${language}: k=7 w-ret has neither mark`)
    assert.equal(inspectMark(req(pane, '[data-colony-ant="w-ret"] [data-ant]')).svgCount, 1, `${language}: k=7 w-ret renders sprite svg only`)

    // Step back to k=6: closed mark disappears again on both hub and hub ColonyCard.
    await click(ctrl(pane, 'back'))
    assert.equal(replayPos(pane), '6')
    assert.equal(inspectMark(req(pane, '[data-colony-ant="coordinator"] [data-ant]')).hasClosedAttr, false, `${language}: scrub back to k=6 clears hub closed mark`)
    assert.equal(inspectMark(req(pane, '[data-colony-card-row="coordinator"] [data-ant]')).hasClosedAttr, false, `${language}: scrub back to k=6 clears card closed mark`)
  })
}

test('P1 closed Graph Replay edge cases: frame-local closed beats done on Lead, retired Lead gets neither mark, and abandoned Replay final frame gets no closed mark', async () => {
  // (b) Retired Lead (killed_at before close) gets NEITHER mark at closed Replay final frame k=N.
  {
    const members = [
      member('coordinator', { role: 'coordinator', status: 'idle', run_state: 'killed', rule: 'member_killed', killed_at: T + 15 }),
      member('impl-1', { status: 'done', run_state: 'stopped', rule: 'latest_post_done', last_post_seq: 1 }),
    ]
    const runs = [run('impl-1', { started_at: T + 5, ended_at: T + 20 })]
    const posts = [
      { author: 'impl-1', text: '@coordinator [done] built' }, // k=1, T+10
      { author: 'impl-1', text: '@coordinator notes wrapped' }, // k=2, T+20 (Lead killed at T+15)
      { kind: 'system', author: 'system', text: 'Swarm closed.' }, // k=3, T+30
    ]
    const plan = { goal: 'Retire lead', threads: [{ title: 'Core', tasks: [{ title: 'Build', owner: 'impl-1' }] }] }
    const env = await setup({ swarms: [{ id: 'sw1', title: 'Release checklist', state: 'closed', members, runs, posts, plan }] })
    cleanups.push(() => env.unload())
    setMemberCreatedAt(env, { coordinator: T, 'impl-1': T })
    const sw = env.backend.swarm('sw1')
    sw.closed_at = T + 30
    ;[10, 20, 30].forEach((off, i) => {
      sw.posts[i].created_at = T + off
    })

    const pane = await openPane(env)
    await click(button(pane, /Release checklist/))
    await env.tick()
    await click(button(pane, 'Graph'))
    await click(ctrl(pane, 'back')) // k=2
    await click(ctrl(pane, 'forward')) // k=3 (closed final frame)
    assert.equal(replayPos(pane), '3')

    const retHubAnt = req(pane, '[data-colony-ant="coordinator"] [data-ant]')
    assert.equal(retHubAnt.getAttribute('data-ant-pose'), 'retired', 'retired Lead at k=3 keeps retired pose')
    assert.equal(inspectMark(retHubAnt).present, false, 'retired Lead at k=3 gets neither mark on hub')
    assert.equal(inspectMark(retHubAnt).svgCount, 1, 'retired Lead at k=3 renders sprite svg only on hub')

    await click(req(pane, '[data-colony-cell-btn="hub"]'))
    const retCardAnt = req(pane, '[data-colony-card-row="coordinator"] [data-ant]')
    assert.equal(retCardAnt.getAttribute('data-ant-pose'), 'retired', 'retired Lead at k=3 keeps retired pose in hub ColonyCard')
    assert.equal(inspectMark(retCardAnt).present, false, 'retired Lead at k=3 gets neither mark in hub ColonyCard')
    await resetPanes()
  }

  // (c) Abandoned Swarm Replay final frame gets NO closed mark on Lead.
  {
    const members = [
      member('coordinator', { role: 'coordinator', status: 'idle', run_state: 'running', rule: 'swarm_closed' }),
      member('impl-1', { status: 'done', run_state: 'stopped', rule: 'latest_post_done', last_post_seq: 1 }),
    ]
    const runs = [run('impl-1', { started_at: T + 5, ended_at: T + 20 })]
    const posts = [
      { author: 'impl-1', text: '@coordinator [done] shipped' }, // k=1, T+15
      { kind: 'system', author: 'system', text: 'Swarm abandoned.' }, // k=2, T+30
    ]
    const plan = { goal: 'Abandoned', threads: [{ title: 'Core', tasks: [{ title: 'Build', owner: 'impl-1' }] }] }
    const env = await setup({ swarms: [{ id: 'sw1', title: 'Release checklist', state: 'abandoned', members, runs, posts, plan }] })
    cleanups.push(() => env.unload())
    setMemberCreatedAt(env, { coordinator: T, 'impl-1': T })
    const sw = env.backend.swarm('sw1')
    sw.closed_at = T + 30
    ;[15, 30].forEach((off, i) => {
      sw.posts[i].created_at = T + off
    })

    const pane = await openPane(env)
    await click(button(pane, /Release checklist/))
    await env.tick()
    await click(button(pane, 'Graph'))
    await click(ctrl(pane, 'back')) // k=1
    await click(ctrl(pane, 'forward')) // k=2 (abandoned final frame)
    assert.equal(replayPos(pane), '2')

    assert.equal(inspectMark(req(pane, '[data-colony-ant="coordinator"] [data-ant]')).present, false, 'abandoned Replay final frame Lead gets no closed mark on hub')
    await click(req(pane, '[data-colony-cell-btn="hub"]'))
    assert.equal(inspectMark(req(pane, '[data-colony-card-row="coordinator"] [data-ant]')).present, false, 'abandoned Replay final frame Lead gets no closed mark on hub ColonyCard')
    assert.equal(inspectMark(req(pane, '[data-colony-ant="impl-1"] [data-ant]')).hasDoneAttr, true, 'abandoned Replay final frame done worker keeps done mark')
    await resetPanes()
  }

  // (a) Precedence: frame-local `closed` is evaluated BEFORE `done` for a Lead, while pre-close `closed: false` keeps `done`.
  const leadDone = member('coordinator', { role: 'coordinator', status: 'done', run_state: 'running', rule: 'latest_post_done' })
  const leadReplayDone = { ...leadDone, replay_state: 'done' }
  const leadIdle = member('coordinator', { role: 'coordinator', status: 'idle', run_state: 'running', rule: 'swarm_closed' })
  const leadKilled = member('coordinator', { role: 'coordinator', status: 'done', run_state: 'killed', rule: 'member_killed', killed_at: T + 15 })

  assert.equal(antMarkTone(leadDone, leadReplayDone, { closed: false, historical: true }), 'done', 'pre-close k=N-1 done Lead gets done')
  assert.equal(antMarkTone(leadDone, leadReplayDone, { closed: true, historical: true }), 'closed', 'closed Replay k=N evaluates closed BEFORE done on Lead')
  assert.equal(antMarkTone(leadIdle, { ...leadIdle, replay_state: 'working' }, { closed: true, historical: true }), 'closed', 'closed Replay k=N non-done Lead gets closed')
  assert.equal(antMarkTone(leadIdle, { ...leadIdle, replay_state: 'working' }, { closed: false, historical: true }), null, 'pre-close k=N-1 non-done Lead gets null')
  assert.equal(antMarkTone(leadKilled, { ...leadKilled, replay_state: 'retired' }, { closed: true, historical: true }), null, 'retired Lead gets null even on closed Replay k=N')
  assert.equal(antMarkTone(leadIdle, { ...leadIdle, replay_state: 'resting' }, { closed: false, historical: true, swarmState: 'abandoned' }), null, 'abandoned Replay Lead gets null')

  // (a) Full Replay UI: a Lead that posted `[done]` earlier in a closed Swarm gets neutral closed mark (not done) at closing frame k=N.
  // (Per replay-post-rule criterion 7, Replay never marks a Lead `done` at k=N-1; at k=N frame-local `closed` grants the neutral closed mark.)
  {
    const members = [
      member('coordinator', { role: 'coordinator', status: 'idle', run_state: 'running', rule: 'swarm_closed', last_post_seq: 1 }),
      member('impl-1', { status: 'done', run_state: 'stopped', rule: 'latest_post_done' }),
    ]
    const posts = [
      { author: 'coordinator', text: '[done] release checklist complete' }, // k=1, T+10
      { kind: 'system', author: 'system', text: 'Swarm closed.' }, // k=2, T+30
    ]
    const plan = { goal: 'Close after lead done', threads: [{ title: 'Core', tasks: [{ title: 'Ship', owner: 'impl-1' }] }] }
    const env = await setup({ swarms: [{ id: 'sw1', title: 'Release checklist', state: 'closed', members, posts, plan }] })
    cleanups.push(() => env.unload())
    setMemberCreatedAt(env, { coordinator: T, 'impl-1': T })
    const sw = env.backend.swarm('sw1')
    sw.closed_at = T + 30
    ;[10, 30].forEach((off, i) => {
      sw.posts[i].created_at = T + off
    })

    const pane = await openPane(env)
    await click(button(pane, /Release checklist/))
    await env.tick()
    await click(button(pane, 'Graph'))

    // Pre-close k=1: Lead has NO closed mark.
    await click(ctrl(pane, 'back'))
    assert.equal(replayPos(pane), '1')
    assert.equal(inspectMark(req(pane, '[data-colony-ant="coordinator"] [data-ant]')).hasClosedAttr, false, 'Lead [done] at k=1 has no closed mark')

    // Closed final frame k=2: Lead shows neutral closed mark (NOT done mark) on hub and hub ColonyCard.
    await click(ctrl(pane, 'forward'))
    assert.equal(replayPos(pane), '2')
    const hubInfo = inspectMark(req(pane, '[data-colony-ant="coordinator"] [data-ant]'))
    assert.equal(hubInfo.hasClosedAttr, true, 'Lead that posted [done] gets closed mark at k=2 hub')
    assert.equal(hubInfo.hasDoneAttr, false, 'Lead that posted [done] does not get done mark at k=2 hub')
    assert.equal(hubInfo.discStyleFill, 'var(--ui-text-secondary)')

    await click(req(pane, '[data-colony-cell-btn="hub"]'))
    const cardInfo = inspectMark(req(pane, '[data-colony-card-row="coordinator"] [data-ant]'))
    assert.equal(cardInfo.hasClosedAttr, true, 'Lead that posted [done] gets closed mark at k=2 hub ColonyCard')
    assert.equal(cardInfo.hasDoneAttr, false, 'Lead that posted [done] does not get done mark at k=2 hub ColonyCard')
    assert.equal(cardInfo.discStyleFill, 'var(--ui-text-secondary)')
  }
})

// -- Done + unread suppresses tile dot while keeping unread notice -----------------------------

for (const [language, words] of [
  [
    'en',
    {
      members: 'Members',
      done: 'Done',
      unreadNotice: 'Had unread Mentions when its last Run ended',
    },
  ],
  [
    'pt-BR',
    {
      members: 'Membros',
      done: 'Concluído',
      unreadNotice: 'Tinha Menções não lidas ao fim do último Run',
    },
  ],
]) {
  test(`P1 done + unread (${language}): done Member with ended_with_unread shows green done mark, NO tile dot, and keeps unread notice in Members and TranscriptPanel while non-done attention Member keeps amber tile dot`, async () => {
    const gateway = fakeGateway()
      .child('sa-done-unread', {
        rows: [{ role: 'assistant', text: 'Checklist finished', timestamp: T + 20 }],
        running: false,
      })
      .child('sa-attn-unread', {
        rows: [{ role: 'assistant', text: 'Waiting for answer', timestamp: T + 25 }],
        running: false,
      })
      .child('sa-done-read', {
        rows: [{ role: 'assistant', text: 'Implementation complete', timestamp: T + 30 }],
        running: false,
      })
    const members = [
      member('coordinator', { role: 'coordinator', status: 'working', run_state: 'running', rule: 'run_active' }),
      member('editor', {
        status: 'done',
        run_state: 'stopped',
        rule: 'latest_post_done',
        subagent_id: 'sa-done-unread',
        last_post_seq: 1,
      }),
      member('verifier', {
        role: 'verifier',
        status: 'needs_attention',
        run_state: 'stopped',
        rule: 'ended_with_unread',
        subagent_id: 'sa-attn-unread',
      }),
      member('impl-1', {
        status: 'done',
        run_state: 'stopped',
        rule: 'latest_post_done',
        subagent_id: 'sa-done-read',
        last_post_seq: 2,
      }),
    ]
    const runs = [
      run('editor', { subagent_id: 'sa-done-unread', started_at: T + 1, ended_at: T + 20, ended_with_unread: true }),
      run('verifier', { subagent_id: 'sa-attn-unread', started_at: T + 5, ended_at: T + 25, ended_with_unread: true }),
      run('impl-1', { subagent_id: 'sa-done-read', started_at: T + 10, ended_at: T + 30, ended_with_unread: false }),
    ]
    const posts = [
      { author: 'editor', text: '@coordinator [done] guide updated' },
      { author: 'impl-1', text: '@coordinator [done] implemented' },
    ]

    const { pane } = await openSwarmTab({ members, runs, posts }, words.members, { language, gateway })

    // Ordinary attention control: non-done @verifier keeps amber ATTENTION tile dot and unread notice.
    const verifierRow = memberRow(pane, 'verifier')
    assert.equal(inspectMark(req(verifierRow, '[data-ant]')).present, false, `${language}: non-done @verifier has no done mark`)
    assert.equal(tileDotBg(verifierRow), ATTENTION, `${language}: non-done @verifier keeps ATTENTION tile dot`)
    const verifierNotice = req(verifierRow, '[data-ended-unread]')
    assert.equal(textOf(verifierNotice), words.unreadNotice, `${language}: non-done @verifier keeps unread notice copy`)
    assert.equal(req(verifierNotice, 'span[aria-hidden="true"]').style.background, ATTENTION, `${language}: non-done @verifier keeps unread notice dot`)

    // Done + unread @editor in Members: keeps green done mark AND unread notice + dot, suppresses tile dot.
    const editorRow = memberRow(pane, 'editor')
    assert.equal(textOf(req(editorRow, '[data-status]')), words.done, `${language}: @editor keeps ${words.done} status label`)
    const editorMark = inspectMark(req(editorRow, '[data-ant]'))
    assert.equal(editorMark.present, true, `${language}: Members done+unread @editor renders done mark`)
    assert.equal(editorMark.hasDoneAttr, true, `${language}: Members done+unread @editor carries data-ant-done-mark`)
    assert.equal(editorMark.hasClosedAttr, false)
    assert.equal(editorMark.discStyleFill, 'var(--ui-green)', `${language}: Members done+unread @editor disc uses var(--ui-green)`)

    const editorNotice = req(editorRow, '[data-ended-unread]')
    assert.equal(textOf(editorNotice), words.unreadNotice, `${language}: Members done+unread @editor keeps unread notice copy`)
    assert.equal(req(editorNotice, 'span[aria-hidden="true"]').style.background, ATTENTION, `${language}: Members done+unread @editor keeps unread notice dot`)
    assert.equal(tileDotBg(editorRow), null, `${language}: Members done+unread @editor has NO amber or green tile dot`)

    // TranscriptPanel for @editor: keeps green done mark and suppresses tile dot.
    await click(req(editorRow, '[data-member-control="transcript"]'))
    const editorPanel = req(pane, '[data-transcript="editor"]')
    const trEditorMark = inspectMark(req(editorPanel, '[data-ant]'))
    assert.equal(trEditorMark.present, true, `${language}: TranscriptPanel done+unread @editor renders done mark`)
    assert.equal(trEditorMark.hasDoneAttr, true, `${language}: TranscriptPanel done+unread @editor carries data-ant-done-mark`)
    assert.equal(trEditorMark.hasClosedAttr, false)
    assert.equal(trEditorMark.discStyleFill, 'var(--ui-green)')
    assert.equal(tileDotBg(editorPanel), null, `${language}: TranscriptPanel done+unread @editor has NO amber or green tile dot`)
    const trEditorNotice = req(editorPanel, '[data-ended-unread]')
    assert.equal(textOf(trEditorNotice), words.unreadNotice, `${language}: TranscriptPanel done+unread @editor keeps unread notice copy`)
    assert.equal(req(trEditorNotice, 'span[aria-hidden="true"]').style.background, ATTENTION, `${language}: TranscriptPanel done+unread @editor keeps unread notice dot`)
    await click(req(editorPanel, 'button'))

    // TranscriptPanel for @verifier: non-done + unread control keeps amber ATTENTION tile dot and unread notice.
    await click(req(memberRow(pane, 'verifier'), '[data-member-control="transcript"]'))
    const verifierPanel = req(pane, '[data-transcript="verifier"]')
    assert.equal(inspectMark(req(verifierPanel, '[data-ant]')).present, false)
    assert.equal(tileDotBg(verifierPanel), ATTENTION, `${language}: TranscriptPanel non-done @verifier keeps ATTENTION tile dot`)
    const trVerifierNotice = req(verifierPanel, '[data-ended-unread]')
    assert.equal(textOf(trVerifierNotice), words.unreadNotice, `${language}: TranscriptPanel non-done @verifier keeps unread notice copy`)
    assert.equal(req(trVerifierNotice, 'span[aria-hidden="true"]').style.background, ATTENTION, `${language}: TranscriptPanel non-done @verifier keeps unread notice dot`)
    await click(req(verifierPanel, 'button'))

    // Negative control: done @impl-1 with ended_with_unread: false renders NO unread notice in TranscriptPanel.
    await click(req(memberRow(pane, 'impl-1'), '[data-member-control="transcript"]'))
    const implPanel = req(pane, '[data-transcript="impl-1"]')
    assert.equal(inspectMark(req(implPanel, '[data-ant]')).hasDoneAttr, true, `${language}: TranscriptPanel done+read @impl-1 carries data-ant-done-mark`)
    assert.equal(tileDotBg(implPanel), null, `${language}: TranscriptPanel done+read @impl-1 has NO tile dot`)
    assert.equal(implPanel.querySelector('[data-ended-unread]') === null, true, `${language}: TranscriptPanel done+read @impl-1 renders NO unread notice`)
  })
}
