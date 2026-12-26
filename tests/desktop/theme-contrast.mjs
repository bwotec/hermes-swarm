// WCAG contrast of the four ant marks in jsdom, both shells in light and dark. Root and body
// custom properties come from dist/assets CSS. Only the foreground, background and floating surface seed colours
// used by the marks come from the runtime palettes (Portal and Nous), overriding built defaults.
// The callback's sourceOf(name) identifies the winning source for each property.
import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'

import { DESKTOP_CSS_DIR, DESKTOP_DIR, DESKTOP_SRC } from './harness.mjs'

const stripCssComments = (css) => css.replace(/\/\*[\s\S]*?\*\//g, '')

/** Extract custom-property rule blocks matching `selectors` from CSS source (unwrapping `@layer`). */
function extractCustomPropBlocks(css, selectorPred) {
  const clean = stripCssComments(css).replace(/@layer [^{};]+;/g, '')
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

function readThemePaletteBlock(source, blockKey) {
  const re = new RegExp(`\\b${blockKey}\\s*:\\s*\\{([\\s\\S]*?)\\}`)
  const match = source.match(re)
  if (!match) return {}
  const pairs = {}
  for (const m of match[1].matchAll(/(\w+)\s*:\s*'([^']+)'/g)) pairs[m[1]] = m[2]
  return pairs
}

function loadDesktopThemeData() {
  const portal = readFileSync(path.join(DESKTOP_SRC, 'themes', 'portal.ts'), 'utf8')
  const presets = readFileSync(path.resolve(DESKTOP_DIR, '../shared/src/theme-presets.ts'), 'utf8')
  const nous = presets.split('nous: {')[1]?.split('\n  },')[0] ?? ''
  function mode(id, shell, dark) {
    const palette = readThemePaletteBlock(shell ? portal : nous, dark ? 'darkColors' : 'colors')
    if (!palette.background || !palette.foreground) throw new Error(`Missing runtime seed colours for ${id}`)
    if (!palette.popover) throw new Error(`Missing the runtime colour of a floating surface for ${id}`)
    const seeds = { '--theme-background-seed': palette.background, '--theme-foreground': palette.foreground, '--theme-elevated-seed': palette.popover }
    return { id, shell, dark, seeds }
  }

  const css = readdirSync(DESKTOP_CSS_DIR)
    .filter((file) => file.endsWith('.css'))
    .map((file) => readFileSync(path.join(DESKTOP_CSS_DIR, file), 'utf8'))
    .join('\n')
  const baseCssText = themeRules(css)
  return {
    baseCssText,
    builtProperties: new Set([...baseCssText.matchAll(/(--[\w-]+)\s*:/g)].map((match) => match[1])),
    modes: [
      mode('redesigned-light', 'portal', false),
      mode('redesigned-dark', 'portal', true),
      mode('classic-light', null, false),
      mode('classic-dark', null, true),
    ],
  }
}

function themeRules(css) {
  return extractCustomPropBlocks(css, (selector) =>
    /^(?:body|:root(?:,:host|\.dark|\[data-shell=["']?portal["']?\](?::not\(\.dark\)|\s+body)?)?)$/.test(selector),
  ).join('\n')
}

export const DESKTOP_THEME_DATA = loadDesktopThemeData()

export function withDesktopTheme(mode, fn, builtCss) {
  const root = document.documentElement
  const prevShell = root.getAttribute('data-shell')
  const prevDark = root.classList.contains('dark')
  const style = document.createElement('style')
  style.textContent = builtCss === undefined ? DESKTOP_THEME_DATA.baseCssText : themeRules(builtCss)
  document.head.appendChild(style)
  if (mode.shell) root.setAttribute('data-shell', mode.shell)
  else root.removeAttribute('data-shell')
  root.classList.toggle('dark', mode.dark)
  const previous = new Map()
  for (const [name, value] of Object.entries(mode.seeds)) {
    previous.set(name, root.style.getPropertyValue(name))
    root.style.setProperty(name, value)
  }
  try {
    const sourceOf = (name) => {
      if (Object.hasOwn(mode.seeds, name)) return 'runtime seed'
      return readCustomProp(document.body, name) ? 'built CSS' : null
    }
    return fn(sourceOf)
  } finally {
    for (const [name, value] of previous) root.style.setProperty(name, value)
    style.remove()
    if (prevShell === null) root.removeAttribute('data-shell')
    else root.setAttribute('data-shell', prevShell)
    root.classList.toggle('dark', prevDark)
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

function markProperty(el, name, fallback) {
  const value = readCustomProp(el, name)
  if (value) return value
  // Classic uses the second branch of the marks' Portal/Classic pairs. Neither
  // default shell has a custom skin, so its optional window override is absent.
  const classic = document.documentElement.getAttribute('data-shell') !== 'portal'
  if (fallback && (name === '--portal-skin-window' || (classic && name.startsWith('--portal-')))) return ''
  throw new Error(`Missing built Desktop property ${name}`)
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
      const val = markProperty(el, varName, fallback)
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

export function resolveCssColor(expr, el, seen = new Set()) {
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
      const val = markProperty(el, varName, fallback)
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

export function compositeOver(fg, bg) {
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

export function contrastRatio(c1, c2) {
  const l1 = relativeLuminance(c1)
  const l2 = relativeLuminance(c2)
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05)
}
