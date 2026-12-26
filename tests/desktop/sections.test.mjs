// desktop/plugin.js is one file (the Desktop loader reads only that file), cut into named sections so
// parallel work edits separate regions: each section opens with a `// == <name> ===` banner and holds
// its own catalog block (`addMessages({...})`), its own styles (`addStyles({...})`) and its own views.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'

import { PLUGIN_PATH } from './harness.mjs'

const source = readFileSync(PLUGIN_PATH, 'utf8')
const banners = [...source.matchAll(/^\/\/ == (.+?) =+$/gm)].map((m) => ({ name: m[1], at: m.index }))
/** The section that holds source offset `at`, or null before the first banner. */
const sectionAt = (at) => banners.filter((b) => b.at < at).at(-1)?.name ?? null

/** The style names of each `addStyles` block of `text`, one list per block. A block runs from its column-0
 *  `addStyles({` line to its column-0 `})` line; its style names are the keys indented by exactly two
 *  spaces (keys nested deeper belong to one style's own object). */
function styleNamesByBlock(text) {
  return [...text.matchAll(/^addStyles\(\{\n([\s\S]*?)\n\}\)$/gm)].map((block) =>
    [...block[1].matchAll(/^ {2}(?:([\w$]+)|'([^'\n]+)'|"([^"\n]+)")\s*:/gm)].map((m) => m[1] ?? m[2] ?? m[3]),
  )
}

/** Style names defined more than once across (or within) the `addStyles` blocks of `text`, sorted. */
function duplicateStyleNames(text) {
  const names = styleNamesByBlock(text).flat()
  return [...new Set(names.filter((name, i) => names.indexOf(name) !== i))].sort()
}

test('the style checker reports a name two addStyles blocks both define', () => {
  const synthetic = [
    'addStyles({',
    "  row: { display: 'flex' },",
    '  // a comment',
    '  card: {',
    "    row: 'nested keys are not style names',",
    '  },',
    '})',
    '',
    'addStyles({',
    '  post: (focused) => ({',
    "    border: focused ? 'a' : 'b',",
    '  }),',
    "  row: { display: 'grid' },",
    '})',
  ].join('\n')
  assert.deepEqual(styleNamesByBlock(synthetic), [['row', 'card'], ['post', 'row']])
  assert.deepEqual(duplicateStyleNames(synthetic), ['row'])
})

test('a style name belongs to exactly one addStyles block', () => {
  assert.ok(styleNamesByBlock(source).flat().length >= 36, 'the checker reads every block')
  assert.deepEqual(duplicateStyleNames(source), [])
})

test('the pane source is ordered in the named sections', () => {
  assert.deepEqual(
    banners.map((b) => b.name),
    [
      'Shared',
      'Jobs',
      'Ant sprite',
      'Plan model',
      'Full-history loader',
      'Entry points',
      'Header and tabs',
      'Swarm list',
      'Overview',
      'Board',
      'Decisions',
      'Work links of a Member',
      'Members and the transcript viewer',
      'History / Raw',
      'Graph tab',
    ],
  )
})

test('only the file header and the imports come before the first section', () => {
  const head = source.slice(0, banners[0]?.at ?? source.length)
  const code = head.split('\n').filter((line) => line.trim() && !line.startsWith('//'))
  assert.deepEqual(code, ["import * as SDK from '@hermes/plugin-sdk'", "import * as React from 'react'"])
})

test('each section has at most one catalog block and one styles block, and they open at column 0', () => {
  for (const kind of ['addMessages', 'addStyles']) {
    const owners = [...source.matchAll(new RegExp(`^${kind}\\(\\{$`, 'gm'))].map((m) => sectionAt(m.index))
    assert.ok(owners.length >= 7, `${kind}: found ${owners.length} blocks`)
    assert.equal(owners.includes(null), false, `${kind}: a block before the first section`)
    assert.deepEqual(owners, [...new Set(owners)], `${kind}: one block per section`)
    const indented = [...source.matchAll(new RegExp(`^[ \\t]+${kind}\\(`, 'gm'))].length
    assert.equal(indented, 0, `${kind}: every call opens at column 0`)
  }
})
