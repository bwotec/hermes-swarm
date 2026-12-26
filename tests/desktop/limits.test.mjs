// Hard limits of the Desktop UI standard (AGENTS.md hard rule 7), checked on the shipped source.
import looseAssert from 'node:assert'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'

import { absent, DESKTOP_CSS_DIR, DESKTOP_SRC, REPO, textOf } from './harness.mjs'

const DESKTOP_DIR = path.join(REPO, 'desktop')
// Nested folders included: the host ships and lints every desktop/**/*.js but loads only plugin.js.
const files = readdirSync(DESKTOP_DIR, { recursive: true })
  .filter((name) => /\.[cm]?js$/.test(name))
  .sort()
const sources = files.map((name) => ({ name, text: readFileSync(path.join(DESKTOP_DIR, name), 'utf8') }))

/** Lines of every desktop source matching `pattern`, as `file:line: text`. */
function hits(pattern) {
  const found = []
  for (const { name, text } of sources) {
    text.split('\n').forEach((line, i) => {
      if (pattern.test(line)) found.push(`${name}:${i + 1}: ${line.trim()}`)
    })
  }
  return found
}

test('the desktop half is the single plugin.js', () => {
  assert.deepEqual(files, ['plugin.js'])
})

// Whitespace and comments, as they may sit between `from` / `import` and the specifier. Comments are
// skipped here rather than stripped from the text, so a `//` inside a string (a URL) stays intact.
const GAP = String.raw`(?:\s|/\*[\s\S]*?\*/|//[^\n]*(?:\n|$))*`
// A quoted specifier; it may hold the other quote character (`"./it's.js"`).
const SPECIFIER = String.raw`(?:'([^'\n]+)'|"([^"\n]+)")`
const SPECIFIER_RE = new RegExp(String.raw`(?<![\w$.])(?:from|import)${GAP}(?:\(${GAP})?${SPECIFIER}`, 'g')

/** Every module specifier `text` names, in source order: `... from 'x'` (imports and re-exports, with or
 *  without a space), the binding-free `import 'x'`, and a literal dynamic `import('x')`, with comments
 *  allowed before the specifier. A specifier is never a template literal, except in `import(`, which
 *  `loaderViolations` refuses in any form. */
const importSpecifiers = (text) => [...text.matchAll(SPECIFIER_RE)].map((m) => m[1] ?? m[2])

// The host's import map (apps/desktop/src/sdk/runtime.ts). The Desktop loader evaluates plugin.js
// from a blob: URL and refuses every other specifier up front (runtime-loader.ts), so a relative
// path, a URL or an unmapped package would pass `node --test` here and still fail to load in Hermes.
const IMPORT_MAP = new Set(['@hermes/plugin-sdk', 'react', 'react/jsx-runtime', 'react/jsx-dev-runtime'])

/** What the loader would refuse in `text`: each unmapped specifier, and every dynamic import or require. */
function loaderViolations(text) {
  const refused = importSpecifiers(text).filter((specifier) => !IMPORT_MAP.has(specifier))
  const dynamic = [...text.matchAll(/(?<![\w$.])(import|require)\s*\(/g)].map((m) => `${m[1]}(`)
  return [...refused, ...dynamic]
}

test('the loader rule catches a relative path, a URL or an unmapped package in every import form', () => {
  const probe = [
    "import './side-effect.js'",
    'import "../double-quoted.js"',
    "import x from './default.js'",
    "import {\n  a,\n  b as c,\n} from './multi-line.js'",
    "import * as ns from'https://cdn.example/no-space.js'",
    "export * from './re-export.js'",
    "export { a as b } from 'lodash'",
    "import x2 from /* c */ './block-comment-static.js'",
    "import /* c */ './block-comment-bare.js'",
    "export * from /* c */ './block-comment-re-export.js'",
    "import y from // c\n  './line-comment.js'",
    'export * from "./it\'s.js"',
    "const lazy = await import('./dynamic.js')",
    'const cjs = require("./required.js")',
    "import '@hermes/plugin-sdk'",
    "import { jsx } from 'react/jsx-runtime'",
    "const url = import.meta.url",
  ].join('\n')
  assert.deepEqual(loaderViolations(probe), [
    './side-effect.js',
    '../double-quoted.js',
    './default.js',
    './multi-line.js',
    'https://cdn.example/no-space.js',
    './re-export.js',
    'lodash',
    './block-comment-static.js',
    './block-comment-bare.js',
    './block-comment-re-export.js',
    './line-comment.js',
    "./it's.js",
    './dynamic.js',
    'import(',
    'require(',
  ])
})

test('every desktop source passes the loader rule', () => {
  assert.deepEqual(
    sources.flatMap(({ name, text }) => loaderViolations(text).map((violation) => `${name}: ${violation}`)),
    [],
  )
})

test('plugin.js imports only @hermes/plugin-sdk and react, statically', () => {
  const specifiers = sources.flatMap(({ text }) => importSpecifiers(text))
  assert.deepEqual([...new Set(specifiers)].sort(), ['@hermes/plugin-sdk', 'react'])
  assert.deepEqual(hits(/\bimport\s*\(|\brequire\s*\(/), [])
})

// Every CSS named and system colour; `transparent`, `inherit` and `currentColor` stay allowed.
const NAMED_COLOURS = `aliceblue antiquewhite aqua aquamarine azure beige bisque black blanchedalmond blue blueviolet
  brown burlywood cadetblue chartreuse chocolate coral cornflowerblue cornsilk crimson cyan darkblue darkcyan
  darkgoldenrod darkgray darkgreen darkgrey darkkhaki darkmagenta darkolivegreen darkorange darkorchid darkred
  darksalmon darkseagreen darkslateblue darkslategray darkslategrey darkturquoise darkviolet deeppink deepskyblue
  dimgray dimgrey dodgerblue firebrick floralwhite forestgreen fuchsia gainsboro ghostwhite gold goldenrod gray
  green greenyellow grey honeydew hotpink indianred indigo ivory khaki lavender lavenderblush lawngreen
  lemonchiffon lightblue lightcoral lightcyan lightgoldenrodyellow lightgray lightgreen lightgrey lightpink
  lightsalmon lightseagreen lightskyblue lightslategray lightslategrey lightsteelblue lightyellow lime limegreen
  linen magenta maroon mediumaquamarine mediumblue mediumorchid mediumpurple mediumseagreen mediumslateblue
  mediumspringgreen mediumturquoise mediumvioletred midnightblue mintcream mistyrose moccasin navajowhite navy
  oldlace olive olivedrab orange orangered orchid palegoldenrod palegreen paleturquoise palevioletred papayawhip
  peachpuff peru pink plum powderblue purple rebeccapurple red rosybrown royalblue saddlebrown salmon sandybrown
  seagreen seashell sienna silver skyblue slateblue slategray slategrey snow springgreen steelblue tan teal
  thistle tomato turquoise violet wheat white whitesmoke yellow yellowgreen accentcolor accentcolortext
  activetext buttonborder buttonface buttontext canvas canvastext field fieldtext graytext highlight
  highlighttext linktext mark marktext selecteditem selecteditemtext visitedtext`.split(/\s+/)

/** The user-facing catalog blocks of a source: every `addMessages({` line up to its closing `})` line. */
const catalogBlocks = (text) => [...text.matchAll(/^addMessages\(\{\n[\s\S]*?\n\}\)$/gm)].map((m) => m[0])

// The one exception (AGENTS.md hard rule 7): one marked block holding the ant sprite palette (ramps, tile
// tints, fixed inks of the ant style) and the three embedded PNG scenes. Blanked before scanning.
const PALETTE_BLOCK = /^\/\/ <ant-sprite-palette>$[\s\S]*?^\/\/ <\/ant-sprite-palette>$/gm
const paletteBlocks = (text) => [...text.matchAll(PALETTE_BLOCK)]
const withoutPalette = (text) => text.replace(PALETTE_BLOCK, (block) => block.replace(/[^\n]/g, ''))

const NAMED = new RegExp(`(?<![\\w-])(${NAMED_COLOURS.join('|')})(?![\\w-])`, 'i')

/** Every colour literal, colour function and colour name in `text` outside the palette block, as
 *  `file:line: text` (names: in code string literals; the user-facing catalog is prose, left out). */
function colourViolations(name, text) {
  const code = withoutPalette(text)
  const found = []
  code.split('\n').forEach((line, i) => {
    if (
      /#[0-9a-fA-F]{3,8}\b(?![-\w])/.test(line) ||
      /\b(rgba?|hsla?|oklch|oklab|lab|lch|hwb|color-mix|light-dark|color)\s*\(/i.test(line) ||
      /(?<![\w-])data:(?:[a-z0-9_.+-]+\/[a-z0-9_.+-]+)?(?:;[^,\s'"`)]+)*,/i.test(line)
    ) {
      found.push(`${name}:${i + 1}: ${line.trim()}`)
    }
  })
  const prose = catalogBlocks(code).reduce((rest, block) => rest.replace(block, ''), code)
  for (const match of prose.matchAll(/'([^'\n]*)'|"([^"\n]*)"|`([^`]*)`/g)) {
    const literal = match[1] ?? match[2] ?? match[3]
    if (NAMED.test(literal.replace(/var\(--[\w-]+\)/g, ''))) found.push(`${name}: '${literal}'`)
  }
  return found
}

test('the colour rule exempts exactly the marked sprite palette block, nothing around it', () => {
  const probe = [
    "const before = 'var(--ui-text-primary)'",
    '// <ant-sprite-palette>',
    "const ink = { e: '#1c1720', g: 'rgba(226, 238, 255, 0.72)', named: 'gold' }",
    'const ramp = (hue) => `hsl(${hue} 50% 40%)`',
    "const both = 'light-dark(#fff, #000)'",
    '// </ant-sprite-palette>',
    "const hex = '#123456'",
    "const fn = 'color-mix(in srgb, var(--a) 20%, transparent)'",
    'const scheme = `light-dark(${a}, ${b})`',
    "const tint = 'hsl(40 50% 50%)'",
    "const name = 'rebeccapurple'",
    "const fine = 'var(--ui-accent)'",
  ].join('\n')
  assert.deepEqual(colourViolations('probe', probe), [
    "probe:7: const hex = '#123456'",
    "probe:8: const fn = 'color-mix(in srgb, var(--a) 20%, transparent)'",
    'probe:9: const scheme = `light-dark(${a}, ${b})`',
    "probe:10: const tint = 'hsl(40 50% 50%)'",
    "probe: 'rebeccapurple'",
  ])
  // An unclosed block exempts nothing.
  assert.equal(colourViolations('probe', "// <ant-sprite-palette>\nconst hex = '#123456'").length, 1)
})

test('no colour literals: only host CSS theme variables, outside the one sprite palette block', () => {
  assert.deepEqual(
    sources.flatMap(({ name, text }) => colourViolations(name, text)),
    [],
  )
})

test('the sprite palette is one block, inside the Ant sprite section, and holds no theme variable', () => {
  const [plugin] = sources.filter(({ name }) => name === 'plugin.js')
  const blocks = sources.flatMap(({ text }) => paletteBlocks(text))
  assert.equal(blocks.length, 1, 'one marked block in the whole Desktop source')
  const banners = [...plugin.text.matchAll(/^\/\/ == (.+?) =+$/gm)]
  const section = banners.filter((banner) => banner.index < blocks[0].index).at(-1)?.[1]
  assert.equal(section, 'Ant sprite')
  assert.equal(/var\(--/.test(blocks[0][0]), false)
})

const DATA_URI_G = /(?<![\w-])data:(?:[a-z0-9_.+-]+\/[a-z0-9_.+-]+)?(?:;[^,\s'"`)]+)*,[^\s'"`)]*/gi

test('the colour rule catches data: URIs outside the sprite palette block and allows them inside', () => {
  const probe = [
    "const ok = { data: value, attr: 'data-ant' }",
    '// <ant-sprite-palette>',
    "const insidePng = 'data:image/png;base64,AA=='",
    "const insideSvg = 'data:image/svg+xml,<svg/>'",
    '// </ant-sprite-palette>',
    "const outsidePng = 'data:image/png;base64,AA=='",
    "const outsideSvg = 'data:image/svg+xml,<svg/>'",
    "const outsideTxt = 'data:text/plain,hello'",
  ].join('\n')
  assert.deepEqual(colourViolations('probe', probe), [
    "probe:6: const outsidePng = 'data:image/png;base64,AA=='",
    "probe:7: const outsideSvg = 'data:image/svg+xml,<svg/>'",
    "probe:8: const outsideTxt = 'data:text/plain,hello'",
  ])
  assert.equal(colourViolations('probe', "// <ant-sprite-palette>\nconst p = 'data:image/png;base64,AA=='").length, 1)
})

test('shipped desktop source has zero data: URIs outside the palette block and three base64 PNGs inside', () => {
  const outside = sources.flatMap(({ name, text }) =>
    [...withoutPalette(text).matchAll(DATA_URI_G)].map((m) => `${name}: ${m[0]}`),
  )
  assert.deepEqual(outside, [])
  const blocks = sources.flatMap(({ text }) => paletteBlocks(text))
  assert.equal(blocks.length, 1, 'one marked palette block')
  const inside = [...blocks[0][0].matchAll(DATA_URI_G)].map((m) => m[0])
  assert.equal(inside.length, 3, `expected 3 data: URIs in palette block, found ${inside.length}`)
  assert.equal(inside.every((uri) => uri.startsWith('data:image/png;base64,')), true, 'all 3 data: URIs are base64 PNGs')
})

test('every ink in ANT_INKS is drawn and every cell of every ANT_STYLES grid is accounted for', async () => {
  const { ANT_STYLES, ANT_INKS } = await import(pathToFileURL(path.join(DESKTOP_DIR, 'plugin.js')).href)
  assert.ok(ANT_STYLES && typeof ANT_STYLES === 'object', 'ANT_STYLES is exported')
  assert.ok(ANT_INKS && typeof ANT_INKS === 'object', 'ANT_INKS is exported')
  const styles = ['A']
  assert.deepEqual(Object.keys(ANT_STYLES).sort(), styles)
  assert.deepEqual(Object.keys(ANT_INKS).sort(), [...styles, 'shared'].sort())
  const sharedKeys = Object.keys(ANT_INKS.shared)
  const allDrawn = new Set()
  for (const id of styles) {
    assert.deepEqual(Object.keys(ANT_STYLES[id]).sort(), ['mini', 'queen', 'worker'])
    const ownKeys = Object.keys(ANT_INKS[id])
    const drawn = new Set()
    const grids = [...Object.values(ANT_STYLES[id].worker), ...Object.values(ANT_STYLES[id].queen), ...Object.values(ANT_STYLES[id].mini)]
    for (const grid of grids) for (const row of grid) for (const ch of row) drawn.add(ch)
    for (const ch of drawn) allDrawn.add(ch)
    assert.deepEqual(ownKeys.filter((ch) => !drawn.has(ch)), [], `style ${id}: unused own inks`)
    const allowed = new Set(['.', 'o', 'd', 'm', 'l', 'h', 'z', ...sharedKeys, ...ownKeys])
    assert.deepEqual([...drawn].filter((ch) => !allowed.has(ch)), [], `style ${id}: unknown grid cells`)
  }
  assert.deepEqual(sharedKeys.filter((ch) => !allDrawn.has(ch)), [], 'unused shared inks')
})

test('the colour scan leaves out exactly the catalog: every key of both languages, once', async () => {
  const { MESSAGES } = await import(pathToFileURL(path.join(DESKTOP_DIR, 'plugin.js')).href)
  const skipped = sources
    .flatMap(({ text }) => catalogBlocks(text))
    .flatMap((block) => [...block.matchAll(/^\s+'([\w.]+)':/gm)].map((m) => m[1]))
  assert.deepEqual(skipped.sort(), [...Object.keys(MESSAGES.en), ...Object.keys(MESSAGES['pt-BR'])].sort())
})

const usedVariables = [
  ...new Set(sources.flatMap(({ text }) => [...text.matchAll(/var\(\s*(--[\w-]+)\s*[,)]/g)].map((m) => m[1]))),
].sort()
const definitions = (css) => new Set([...css.matchAll(/(?<![\w-])(--[\w-]+)\s*:/g)].map((m) => m[1]))

/** `styles.css` without its `@theme` blocks: Tailwind inlines those and emits a variable only if the app uses it. */
function withoutThemeBlocks(css) {
  let out = ''
  let i = 0
  for (const match of css.matchAll(/@theme\b[^{]*\{/g)) {
    if (match.index < i) continue
    out += css.slice(i, match.index)
    let depth = 1
    let j = match.index + match[0].length
    for (; j < css.length && depth; j += 1) depth += css[j] === '{' ? 1 : css[j] === '}' ? -1 : 0
    i = j
  }
  return out + css.slice(i)
}

/** Every `'--name'` literal in applyTheme's module: the variables it sets on the root element. */
const themeSetVariables = () =>
  new Set([...readFileSync(path.join(DESKTOP_SRC, 'themes', 'context.tsx'), 'utf8').matchAll(/'(--[\w-]+)'/g)].map((m) => m[1]))

test('every CSS variable the pane uses exists at runtime in the built Desktop CSS', () => {
  const built = new Set()
  for (const file of readdirSync(DESKTOP_CSS_DIR).filter((name) => name.endsWith('.css'))) {
    for (const name of definitions(readFileSync(path.join(DESKTOP_CSS_DIR, file), 'utf8'))) built.add(name)
  }
  const applied = themeSetVariables()
  assert.ok(usedVariables.length > 5, `found ${usedVariables.length} variables`)
  assert.deepEqual(usedVariables.filter((name) => !built.has(name) && !applied.has(name)), [])
})

/** Every stylesheet under the Desktop sources (styles.css, the redesign tokens, component CSS). */
function sourceStylesheets(dir = DESKTOP_SRC) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) return entry.name === 'node_modules' ? [] : sourceStylesheets(full)
    return entry.name.endsWith('.css') ? [full] : []
  })
}

test('every CSS variable the pane uses is defined by design, not emitted by chance', () => {
  const declared = new Set(
    sourceStylesheets().flatMap((file) => [...definitions(withoutThemeBlocks(readFileSync(file, 'utf8')))]),
  )
  const applied = themeSetVariables()
  assert.deepEqual(usedVariables.filter((name) => !declared.has(name) && !applied.has(name)), [])
})

test('one write call, the Decision answers: no other POST, and no PUT, PATCH or DELETE', () => {
  const writes = hits(/\b(POST|PUT|PATCH|DELETE)\b|\bmethod\s*:/)
  assert.equal(writes.length, 1, writes.join('\n'))
  assert.match(writes[0], /await rest\(`\/swarms\/\$\{enc\([\w.]+\)\}\/decisions\/answers`, \{ method: 'POST', body: /)
  assert.deepEqual(hits(/\bfetch\s*\(|XMLHttpRequest|\bsocket\b/), [])
})

// The one keyboard handler allowed is the tab strip's `onKeyDown` (Left, Right, Home and End, the usual
// tabs pattern), in the Header and tabs section. Tab, Enter and Escape are never named, anywhere.
const KEY_HANDLER = /key(down|up|press)|onKey(Down|Up|Press)|KEYBINDS_AREA/gi
const HOST_KEYS = /['"`](Tab|Enter|Escape|Esc)['"`]|\b(Tab|Enter|Escape|Esc)\s*:|\b(keyCode|charCode)\b|\.which\b|\bevent\.code\b/

/** Lines of `text` that handle keys outside the tab strip, or that name a key the host owns. */
function keyboardViolations(name, text) {
  const banners = [...text.matchAll(/^\/\/ == (.+?) =+$/gm)]
  const sectionAt = (offset) => banners.filter((banner) => banner.index < offset).at(-1)?.[1] ?? null
  const found = []
  let offset = 0
  text.split('\n').forEach((line, i) => {
    const handlers = line.match(KEY_HANDLER) ?? []
    const stray = handlers.some((handler) => handler !== 'onKeyDown') || (handlers.length && sectionAt(offset) !== 'Header and tabs')
    if (stray || HOST_KEYS.test(line)) found.push(`${name}:${i + 1}: ${line.trim()}`)
    offset += line.length + 1
  })
  return found
}

test('the keyboard rule allows only the tab strip handler and still catches Tab, Enter and Escape', () => {
  const probe = [
    '// == Header and tabs ====',
    'const TAB_MOVES = { ArrowLeft: -1, ArrowRight: 1, Home: 0, End: 9 }',
    'const onKeyDown = (event) => TAB_MOVES[event.key]',
    "h('div', { role: 'tablist', onKeyDown })",
    "if (event.key === 'Enter') open()",
    'const more = { Escape: close }',
    "h('div', { onKeyUp })",
    '// == Board ====',
    "h('div', { onKeyDown: jump })",
    "ctx.addEventListener(document, 'keydown', jump)",
    'if (event.keyCode === 9) skip()',
    'const tab = `Tab`',
  ].join('\n')
  assert.deepEqual(keyboardViolations('probe', probe), [
    "probe:5: if (event.key === 'Enter') open()",
    'probe:6: const more = { Escape: close }',
    "probe:7: h('div', { onKeyUp })",
    "probe:9: h('div', { onKeyDown: jump })",
    "probe:10: ctx.addEventListener(document, 'keydown', jump)",
    'probe:11: if (event.keyCode === 9) skip()',
    'probe:12: const tab = `Tab`',
  ])
})

test('no keyboard capture beyond the tab strip: Tab, Enter and Esc stay with the host', () => {
  assert.deepEqual(
    sources.flatMap(({ name, text }) => keyboardViolations(name, text)),
    [],
  )
  const [plugin] = sources.filter(({ name }) => name === 'plugin.js')
  const moves = /^const TAB_MOVES = \{([^}\n]*)\}$/m.exec(plugin.text)
  assert.ok(moves, 'the tab strip names its keys in one map')
  assert.deepEqual([...moves[1].matchAll(/(\w+)\s*:/g)].map((m) => m[1]).sort(), ['ArrowLeft', 'ArrowRight', 'End', 'Home'])
})

// sdk/open-workspace.ts: an explicit `dock` (an object; the string form is refused) wins over
// `surface: 'tool-panel'`, so the one dock is today's Classic tile, passed only when the host says Classic.
test('the workspace pane asks for the tool panel, and docks right only in Classic, never in the string form', () => {
  assert.deepEqual(hits(/dock\s*:\s*['"`]/), [])
  const docks = hits(/\bdock\s*:/)
  assert.equal(docks.length, 1, docks.join('\n'))
  assert.match(docks[0], /: \.\.\.\(classic \? \{ dock: \{ pane: 'workspace', pos: 'right' \} \} : \{\}\),$/)
  assert.ok(hits(/surface: 'tool-panel'/).length === 1)
  assert.ok(hits(/typeof host\.openWorkspace !== 'function'/).length === 1, 'openWorkspace is feature-detected')
})

test('timers and event listeners only through ctx, so the host clears them on unload', () => {
  assert.deepEqual(
    hits(/(?<!ctx\.)\b(setInterval|setTimeout|requestAnimationFrame|setImmediate|addEventListener|removeEventListener)\s*\(/),
    [],
  )
  assert.deepEqual(hits(/\.on[a-z]+\s*=(?!=)/), [], 'no on<event> handler properties')
})

test('model-written text never reaches the DOM as HTML', () => {
  assert.deepEqual(hits(/dangerouslySetInnerHTML|innerHTML|outerHTML|insertAdjacentHTML|document\.write|createElement\(\s*['"]script/), [])
})

test('no raw host bridges or app storage', () => {
  assert.deepEqual(hits(/hermesDesktop|localStorage|sessionStorage|document\.querySelector/), [])
})

const HARNESS_URL = pathToFileURL(path.join(REPO, 'tests', 'desktop', 'harness.mjs')).href
const GUARD_RESULT_PREFIX = 'DOM_GUARD_RESULT:'
const GUARD_CAPTURE_HELPER = `
const capture = (label, fn) => {
  try {
    fn()
    return { label, threw: false, length: 0, message: '' }
  } catch (err) {
    const msg = String(err?.message ?? err)
    return { label, threw: true, length: msg.length, message: msg.slice(0, 500) }
  }
}
`
const GUARD_MOUNT_PRELUDE = `
const root = await mount(React.createElement('div', null, React.createElement('span', null, 'item')))
const node = root.querySelector('span')
${GUARD_CAPTURE_HELPER}
`

function runGuardProbe(script) {
  const cleanedNodeOptions = (process.env.NODE_OPTIONS || '').replace(/--max-old-space-size=\S+/g, '').trim()
  const env = { ...process.env }
  for (const key of Object.keys(env)) {
    if (key.startsWith('NODE_TEST_')) delete env[key]
  }
  if (cleanedNodeOptions) env.NODE_OPTIONS = cleanedNodeOptions
  else delete env.NODE_OPTIONS
  const res = spawnSync(
    process.execPath,
    ['--max-old-space-size=256', '--input-type=module', '-e', script],
    { encoding: 'utf8', timeout: 15_000, maxBuffer: 4 * 1024 * 1024, env },
  )
  const tail = (res.stderr || '').slice(-400)
  assert.equal(res.error, undefined, `child probe error (${res.error?.code ?? res.error?.message}): ${tail}`)
  assert.equal(res.signal, null, `child probe killed by ${res.signal}: ${tail}`)
  assert.equal(res.status, 0, `child probe exited ${res.status}: ${tail}`)
  const line = (res.stdout || '').split('\n').find((entry) => entry.startsWith(GUARD_RESULT_PREFIX))
  assert.ok(line, `child probe produced no result; stdout=${(res.stdout || '').slice(-300)} stderr=${tail}`)
  return JSON.parse(line.slice(GUARD_RESULT_PREFIX.length))
}

const POSITION_RE = {
  1: /(?:\b(?:operand|arg(?:ument)?|param|position|pos)\s*(?:#|\[\s*)?1\b|\b(?:arg|args|operand|operands)\[\s*0\s*\]|#1\b|\b1st\b|\bfirst\b|\bactual\b)/i,
  2: /(?:\b(?:operand|arg(?:ument)?|param|position|pos)\s*(?:#|\[\s*)?2\b|\b(?:arg|args|operand|operands)\[\s*1\s*\]|#2\b|\b2nd\b|\bsecond\b|\bexpected\b)/i,
}

function refusalProblem(outcome, method, position) {
  if (!outcome.threw) return `${outcome.label}: did not throw`
  if (outcome.length === 0 || outcome.length > 240) {
    return `${outcome.label}: expected short error (<=240 chars), got ${outcome.length} chars (${JSON.stringify(outcome.message.slice(0, 120))})`
  }
  if (/Expected values to be|\+\s*actual\s*-\s*expected/i.test(outcome.message)) {
    return `${outcome.label}: got raw AssertionError (${JSON.stringify(outcome.message.slice(0, 120))})`
  }
  if (!new RegExp(`\\b${method}\\b`).test(outcome.message)) {
    return `${outcome.label}: missing method ${method} (${JSON.stringify(outcome.message)})`
  }
  if (!POSITION_RE[position].test(outcome.message)) {
    return `${outcome.label}: missing operand position ${position} (${JSON.stringify(outcome.message)})`
  }
  return null
}

function assertAllRefused(checks) {
  const problems = checks.map(([outcome, method, position]) => refusalProblem(outcome, method, position)).filter(Boolean)
  assert.deepEqual(problems, [])
}

test('runtime DOM guard refuses node:assert calls with a short error and survives', () => {
  const outcomes = runGuardProbe(`
import assert from 'node:assert'
import { cleanup, mount, React } from ${JSON.stringify(HARNESS_URL)}
${GUARD_MOUNT_PRELUDE}
const results = [
  capture('node:assert equal(node, null)', () => assert.equal(node, null)),
  capture('node:assert deepEqual([node], [])', () => assert.deepEqual([node], [])),
  capture('node:assert notDeepStrictEqual(null, node)', () => assert.notDeepStrictEqual(null, node)),
]
await cleanup()
process.stdout.write(${JSON.stringify(GUARD_RESULT_PREFIX)} + JSON.stringify(results) + '\\n')
`)
  assertAllRefused([
    [outcomes[0], 'equal', 1],
    [outcomes[1], 'deepEqual', 1],
    [outcomes[2], 'notDeepStrictEqual', 2],
  ])
})

test('runtime DOM guard refuses node:assert/strict calls with a short error and survives', () => {
  const outcomes = runGuardProbe(`
import assert from 'node:assert/strict'
import { cleanup, mount, React } from ${JSON.stringify(HARNESS_URL)}
${GUARD_MOUNT_PRELUDE}
const results = [
  capture('node:assert/strict equal(node, null)', () => assert.equal(node, null)),
  capture('node:assert/strict deepEqual([node], [])', () => assert.deepEqual([node], [])),
  capture('node:assert/strict notDeepStrictEqual(null, node)', () => assert.notDeepStrictEqual(null, node)),
]
await cleanup()
process.stdout.write(${JSON.stringify(GUARD_RESULT_PREFIX)} + JSON.stringify(results) + '\\n')
`)
  assertAllRefused([
    [outcomes[0], 'equal', 1],
    [outcomes[1], 'deepEqual', 1],
    [outcomes[2], 'notDeepStrictEqual', 2],
  ])
})

test('runtime DOM guard refuses t.assert calls with a short error and survives', () => {
  const outcomes = runGuardProbe(`
import { test } from 'node:test'
import { cleanup, mount, React } from ${JSON.stringify(HARNESS_URL)}
${GUARD_MOUNT_PRELUDE}
const results = []
await test('outer', async (t) => {
  results.push(capture('t.assert.equal(node, null)', () => t.assert.equal(node, null)))
  results.push(capture('t.assert.deepEqual([node], [])', () => t.assert.deepEqual([node], [])))
  results.push(capture('t.assert.notDeepStrictEqual(null, node)', () => t.assert.notDeepStrictEqual(null, node)))
  await t.test('inner', (sub) => {
    results.push(capture('sub.assert.equal(node, null)', () => sub.assert.equal(node, null)))
  })
})
await cleanup()
process.stdout.write(${JSON.stringify(GUARD_RESULT_PREFIX)} + JSON.stringify(results) + '\\n')
`)
  assertAllRefused([
    [outcomes[0], 'equal', 1],
    [outcomes[1], 'deepEqual', 1],
    [outcomes[2], 'notDeepStrictEqual', 2],
    [outcomes[3], 'equal', 1],
  ])
})

test('runtime DOM guard refuses named imports from node:assert and node:assert/strict', () => {
  const outcomes = runGuardProbe(`
import { equal as looseEqual } from 'node:assert'
import { equal as strictEqual } from 'node:assert/strict'
import { cleanup, mount, React } from ${JSON.stringify(HARNESS_URL)}
${GUARD_MOUNT_PRELUDE}
const results = [
  capture('named node:assert equal(node, null)', () => looseEqual(node, null)),
  capture('named node:assert/strict equal(node, null)', () => strictEqual(node, null)),
]
await cleanup()
process.stdout.write(${JSON.stringify(GUARD_RESULT_PREFIX)} + JSON.stringify(results) + '\\n')
`)
  assertAllRefused([
    [outcomes[0], 'equal', 1],
    [outcomes[1], 'equal', 1],
  ])
})

test('runtime DOM guard refuses nested plain objects, document, window, and foreign jsdom nodes', () => {
  const outcomes = runGuardProbe(`
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import path from 'node:path'
import { DESKTOP_DIR } from ${JSON.stringify(HARNESS_URL)}
${GUARD_CAPTURE_HELPER}
const host = document.createElement('div')
const node = document.createElement('span')
host.append(node)
document.body.append(host)
const nodeModules = process.env.SWARM_BOARD_DESKTOP_NODE_MODULES || path.join(DESKTOP_DIR, 'node_modules')
const { JSDOM } = createRequire(path.join(nodeModules, 'swarm-board-tests.cjs'))('jsdom')
const otherDom = new JSDOM('<!doctype html><html><body><span>other</span></body></html>')
const foreignNode = otherDom.window.document.querySelector('span')
if (foreignNode instanceof globalThis.Node) throw new Error('expected foreign jsdom node')
const results = [
  capture('nested plain object { el: node }', () => assert.deepEqual({ el: node }, {})),
  capture('document', () => assert.equal(document, null)),
  capture('jsdom window', () => assert.equal(window, null)),
  capture('foreign jsdom node', () => assert.equal(foreignNode, null)),
]
otherDom.window.close()
host.remove()
process.stdout.write(${JSON.stringify(GUARD_RESULT_PREFIX)} + JSON.stringify(results) + '\\n')
`)
  assertAllRefused([
    [outcomes[0], 'deepEqual', 1],
    [outcomes[1], 'equal', 1],
    [outcomes[2], 'equal', 1],
    [outcomes[3], 'equal', 1],
  ])
})

test('scalar DOM checks, assert.ok(node), and assert(node) pass as today', (t) => {
  const host = document.createElement('div')
  const badge = document.createElement('span')
  badge.setAttribute('data-badge', '1')
  badge.textContent = '  ready  '
  host.append(badge)
  document.body.append(host)
  try {
    assert.equal(absent(host, '[data-missing]'), true)
    assert.equal(absent(host, '[data-badge]'), false)
    assert.equal(textOf(badge), 'ready')
    assert.equal(badge === null, false)
    assert.equal(host.querySelector('[data-missing]') === null, true)
    assert.ok(badge)
    assert(badge)
    looseAssert.ok(badge)
    looseAssert(badge)
    t.assert.ok(badge)
    assert.deepEqual({ a: 1, b: [2, 3] }, { a: 1, b: [2, 3] })
  } finally {
    host.remove()
  }
})

// --ui-text-tertiary / --ui-text-quaternary are 54% / 36% ink: 3.5:1 and less on the light
// pane surface, under the 4.5:1 small text needs (measured on the live pane at 3.55:1).
// In any form, not only `var(...)`: a class such as `text-(--ui-text-tertiary)` paints the same ink.
test('small text never uses the low-contrast tertiary or quaternary ink', () => {
  assert.deepEqual(usedVariables.filter((name) => /^--ui-text-(tertiary|quaternary)$/.test(name)), [])
  assert.deepEqual(hits(/^(?!\s*(\/\/|\*|\/\*)).*--ui-text-(tertiary|quaternary)\b/), [])
})
