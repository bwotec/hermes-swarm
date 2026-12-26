// formatPost(text): the headings, lists, bold and code of a Board post, as data. Everything else stays text.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'

import { PLUGIN_PATH } from './harness.mjs'

const { formatPost, postSegments } = await import(pathToFileURL(PLUGIN_PATH).href)

const heading = (level, ...children) => ({ kind: 'heading', level, children })
const bold = (...children) => ({ kind: 'bold', children })
const code = (text) => ({ kind: 'code', text })
const block = (lang, text) => ({ kind: 'block', lang, text })
const item = (value, ...children) => ({ kind: 'item', value, children })
const ul = (...children) => ({ kind: 'list', ordered: false, children })
const ol = (...children) => ({ kind: 'list', ordered: true, children })
const text = (value) => ({ text: value })
const same = (source, ...expected) => assert.deepEqual(formatPost(source), expected, JSON.stringify(source))

// -- each kind --------------------------------------------------------------------------------------

test('a heading is one to six hashes, a space and text; #12 at the start of a line is a citation', () => {
  same('# One\ntwo', heading(1, text('One\n')), text('two'))
  same('###### Six', heading(6, text('Six')))
  same('## See **#3**', heading(2, text('See '), bold({ text: '#3', seq: 3 })))
  same('#12 is done', { text: '#12', seq: 12 }, text(' is done'))
  same('####### seven\n#\n#include <x>\n    # indented', text('####### seven\n#\n#include <x>\n    # indented'))
})

test('lists nest by indentation and a number stays the number that was written', () => {
  same('- a\n- b', ul(item(null, text('a\n')), item(null, text('b'))))
  same('* a\n  1. x\n  3) y\n+ b', ul(item(null, text('a\n'), ol(item(1, text('x\n')), item(3, text('y\n')))), item(null, text('b'))))
  same('1. a\n\n   more\n\n2. b\nend', ol(item(1, text('a\n\nmore\n\n')), item(2, text('b\n'))), text('end'))
  same('- a\n1. b', ul(item(null, text('a\n'))), ol(item(1, text('b'))))
  same('- run\n  ```\n  x\n    y\n  ```\n- next', ul(item(null, text('run\n'), block('', 'x\n  y\n')), item(null, text('next'))))
  same('-a\n1.b\n-\n2026 was', text('-a\n1.b\n-\n2026 was'))
})

test('a list deeper than six levels continues on the sixth', () => {
  const deep = Array.from({ length: 40 }, (_, i) => `${'  '.repeat(i)}- ${i}`).join('\n')
  const depth = (nodes) => Math.max(0, ...nodes.map((node) => (node.kind === 'list' ? 1 : 0) + depth(node.children ?? [])))
  assert.equal(depth(formatPost(deep)), 6)
})

test('bold is two asterisks that touch the words inside and no word outside', () => {
  same('**Goal** met', bold(text('Goal')), text(' met'))
  same('(**a**), **b**: **`c` d**', text('('), bold(text('a')), text('), '), bold(text('b')), text(': '), bold(code('c'), text(' d')))
  same('**over\ntwo lines**', bold(text('over\ntwo lines')))
  same('open **kwargs and **Goal**', text('open **kwargs and '), bold(text('Goal')))
})

test('inline code is what stands between two equal runs of backticks', () => {
  same('see `a **b** @c #4` now', text('see '), code('a **b** @c #4'), text(' now'))
  same('``a ` b`` and `open', code('a ` b'), text(' and `open'))
  same('```npm test``` then #4', code('npm test'), text(' then '), { text: '#4', seq: 4 })
  same('`a\n\nb`', text('`a\n\nb`'))
})

test('a fenced block keeps its text as it is, names, numbers and marks included', () => {
  same('```python\n@cache  # 1, #2\n**x**\n- y\n```\nafter', block('python', '@cache  # 1, #2\n**x**\n- y\n'), text('after'))
  same('```\nnever closed #3', block('', 'never closed #3'))
  same('````md\n```js\n#7\n```\n````\n#8', block('md', '```js\n#7\n```\n'), { text: '#8', seq: 8 })
  same('```#7\nbody\n```#9\n#10', block('', '#7\nbody\n#9\n'), { text: '#10', seq: 10 })
  same('```js title=a b\nx\n```', block('', 'js title=a b\nx\n'))
})

test('a fenced block may start right after the mark of a list item', () => {
  same('- ```py\n  @impl-1 #1\n  ```\nAfter #2', ul(item(null, block('py', '@impl-1 #1\n'))), text('After '), { text: '#2', seq: 2 })
  same('1. ```\n   a\n     b\n   ```\n2. next', ol(item(1, block('', 'a\n  b\n')), item(2, text('next'))))
  same('- ```npm test``` then #4', ul(item(null, code('npm test'), text(' then '), { text: '#4', seq: 4 })))
})

test('a block loses the indentation of its fence and keeps the rest, tabs included', () => {
  same('\t```py\n\tif x:\n\t\ty()\n\t```', block('py', 'if x:\n\ty()\n'))
  same('\t```\n\t    four\n\t```', block('', '    four\n'))
  same('  ```\n\ttab\n    four\n  ```', block('', '\ttab\n  four\n'))
  same('-\t```\n\ta\n\t\tb\n\t```', ul(item(null, block('', 'a\n\tb\n'))))
})

// -- ordinary text that only looks like a mark --------------------------------------------------------

test('text of real posts that uses no mark comes out as it does without formatting', () => {
  for (const source of [
    '[done] @impl-1 parser in src/parse.rs (commit a1b2c3d), 14 tests pass. Answers #12, #15.',
    'snake_case_name, __init__.py, _private_, MAX_POST_BYTES',
    '2 * 3 * 4 = 24, 2**3**4, a ** b ** c',
    'globs src/**/*.py and tests/**/*.py, **/*.js',
    'f(*args, **kwargs) and g(**kwargs)',
    '***both*** *one* ****four**** ** spaced **',
    'file.py:12, mail a@example.invalid, `open',
    '---\n===\n> quote\n| a | b |\n~~struck~~ #3\n~~',
    '\\**not bold\\**',
    '',
  ]) same(source, ...postSegments(source))
  assert.deepEqual(formatPost(null), [])
})

test('a text over the cap of the Board comes out without formatting', () => {
  const long = `# Title\n${'x'.repeat(4096)}\n#3`
  same(long, ...postSegments(long))
  assert.equal(formatPost(long.slice(0, 4096))[0].kind, 'heading')
})

// -- generated inputs, fixed seed ---------------------------------------------------------------------

/** mulberry32: a small generator that mixes its seed. */
function random(seed) {
  let a = seed
  return () => {
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}
const SEED = 612
const PIECES = ['**', '*', '***', '`', '``', '```', '````', '\n', '\n', '\n\n', '# ', '### ', '#', '- ', '* ', '1. ', '7) ', '  ', '    ', '\t', ' ', ' ', 'word', 'snake_case', '@impl-1', '#12', '(', ')', '/', '.', ':', 'ação', '🐜', '<b>', '[x](y)', '|']
/** 1,000 inputs: loose marks, half of them short, some with one very long line, some nested deep. */
function* inputs() {
  const next = random(SEED)
  const pick = (list) => list[Math.floor(next() * list.length)]
  for (let i = 0; i < 1000; i += 1) {
    const soup = Array.from({ length: 1 + Math.floor(next() * (i % 2 ? 30 : 400)) }, () => pick(PIECES)).join('')
    const long = i % 10 === 0 ? pick(PIECES).repeat(700) : ''
    const deep = i % 10 === 5 ? Array.from({ length: 40 }, (_, n) => `${' '.repeat(n * 2)}${pick(['- ', '1. '])}${pick(PIECES)}`).join('\n') : ''
    yield (deep + soup + long).slice(0, 4096)
  }
}
const walk = (nodes, visit) => nodes.forEach((node) => { visit(node); walk(node.children ?? [], visit) })
/** The text of the segments in order, with what a segment keeps of its mark: the number of an item, the language of a block. */
function textIn(nodes) {
  let all = ''
  walk(nodes, (node) => { all += (node.value ?? '') + (node.lang ?? '') + (node.text ?? '') })
  return all
}
const tokensIn = (nodes) => {
  const found = []
  walk(nodes, (node) => { if (node.mention || node.seq) found.push(node.text) })
  return found
}

test('generated: never throws, and only the known kinds come out, at most six lists deep', () => {
  const known = new Set(['heading', 'list', 'item', 'bold', 'code', 'block', undefined])
  const seen = new Set()
  const depth = (nodes) => Math.max(0, ...nodes.map((node) => (node.kind === 'list' ? 1 : 0) + depth(node.children ?? [])))
  for (const source of inputs()) {
    const nodes = formatPost(source)
    walk(nodes, (node) => { seen.add(node.kind); assert.equal(known.has(node.kind), true, `${node.kind} for ${JSON.stringify(source)}`) })
    assert.equal(depth(nodes) <= 6, true, JSON.stringify(source))
  }
  assert.deepEqual(seen, known, 'the inputs reach every kind')
})

test('generated: the text is the input with only marks removed', () => {
  const MARKS = /[*`#+\-.)\s]/gu
  const count = (value) => [...value].reduce((map, char) => map.set(char, (map.get(char) ?? 0) + 1), new Map())
  for (const source of inputs()) {
    const out = textIn(formatPost(source))
    assert.equal(out.replace(MARKS, ''), source.replace(MARKS, ''), `words in order for ${JSON.stringify(source)}`)
    const had = count(source)
    for (const [char, n] of count(out)) assert.equal(n <= (had.get(char) ?? 0), true, `${JSON.stringify(char)} was added to ${JSON.stringify(source)}`)
  }
})

test('generated: outside code the Mentions and citations are those the pane finds today', () => {
  for (const source of inputs()) {
    const plain = source.replaceAll('`', '')
    assert.deepEqual(tokensIn(formatPost(plain)), tokensIn(postSegments(plain)), JSON.stringify(plain))
  }
})

// -- work ---------------------------------------------------------------------------------------------

/** How many characters formatPost hands to the string and pattern functions of the language. Counted, not timed. */
function workOf(source) {
  let work = 0
  const undo = []
  const count = (proto, name, cost) => {
    const own = Object.getOwnPropertyDescriptor(proto, name)
    undo.push(() => Object.defineProperty(proto, name, own))
    Object.defineProperty(proto, name, { ...own, value(...args) { const out = own.value.apply(this, args); work += cost(this, args, out); return out } })
  }
  const all = (self) => self.length
  for (const name of ['split', 'trim', 'trimStart', 'trimEnd', 'replace', 'search', 'match', 'toLowerCase']) count(String.prototype, name, all)
  for (const name of ['slice', 'substring']) count(String.prototype, name, (_self, _args, out) => out.length)
  const find = (self, [what, from = 0], out) => (out === -1 || out === false ? self.length - from : out === true ? self.length - from : out - from + what.length)
  for (const name of ['indexOf', 'includes']) count(String.prototype, name, find)
  const exec = Object.getOwnPropertyDescriptor(RegExp.prototype, 'exec')
  undo.push(() => Object.defineProperty(RegExp.prototype, 'exec', exec))
  Object.defineProperty(RegExp.prototype, 'exec', {
    ...exec,
    value(input) {
      const from = this.global || this.sticky ? this.lastIndex : 0
      const out = exec.value.call(this, input)
      work += (out && this.global ? out.index + out[0].length : input.length) - from
      return out
    },
  })
  try {
    formatPost(source)
  } finally {
    for (const fn of undo.reverse()) fn()
  }
  return work
}

test('the work grows with the length of a post, also for a post made to be slow', (t) => {
  const PER_CHARACTER = 24
  const slow = {
    asterisks: '*', 'bold marks': '** ', 'open bold': ' **a', backticks: '`', 'backtick pairs': '` ', 'fence lines': '```\n', 'open fences': '```` ``` `\n',
    hashes: '#', headings: '# a\n', items: '- a\n', 'marks of items': '- ', spaces: ' ', 'empty lines': '\n', 'spaced lines': '  \n', digits: '1', numbers: '1. a\n', citations: '#1 ', names: '@a ', 'tilde lines': '~~~~ ~~~\n', 'open runs': 'a ```js ', issues: 'issue \x231, ', urls: '://a ', underscores: '_', slashes: '/**', plain: 'word ',
  }
  const growing = (char) => { let out = ''; for (let n = 1; out.length < 4096; n += 1) out += `${char.repeat(n)} `; return out }
  const deep = Array.from({ length: 90 }, (_, n) => `${' '.repeat(n)}- a`).join('\n')
  const cases = [...Object.entries(slow).map(([name, unit]) => [name, unit.repeat(4096)]), ['growing backticks', growing('`')], ['growing asterisks', growing('*')], ['deep items', deep]]
  for (const [name, source] of cases) {
    const full = source.slice(0, 4096)
    const work = workOf(full)
    t.diagnostic(`${name}: ${(work / full.length).toFixed(1)} per character`)
    assert.ok(work <= PER_CHARACTER * full.length, `${name}: ${work} for ${full.length} characters`)
  }
})
