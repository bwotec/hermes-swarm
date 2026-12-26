// The Swarm list tells two Swarms with one title apart; the empty screen reads its title first, and the words of its
// main button stay readable while the pointer is on it.
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { afterEach, test } from 'node:test'

import { DESKTOP_CSS_DIR, DESKTOP_DIR, DESKTOP_SRC, absent, cleanup, member, openPane, setup, textOf } from './harness.mjs'
import { DESKTOP_THEME_DATA, compositeOver, contrastRatio, resolveCssColor, withDesktopTheme } from './theme-contrast.mjs'

const envs = []
afterEach(async () => {
  await cleanup()
  for (const env of envs.splice(0)) env.unload()
})

const TITLE = 'Garden checkout'
const spec = (id, title = TITLE, state = 'active') => ({ id, title, state, members: [member('code-1')] })

async function openList(swarms, language = 'en') {
  const env = await setup({ language, swarms })
  envs.push(env)
  return { env, pane: await openPane(env) }
}
const row = (pane, id) => pane.querySelector(`[data-swarm-row="${id}"]`)
const mark = (pane, id) => row(pane, id).querySelector('[data-row-id]')
const marks = (pane) => Object.fromEntries([...pane.querySelectorAll('[data-swarm-row]')].map((el) => [el.dataset.swarmRow, textOf(el.querySelector('[data-row-id]'))]))

for (const language of ['en', 'pt-BR']) {
  test(`${language}: an active and an ended Swarm with one title each show the end of their id; other titles show none`, async () => {
    const { pane } = await openList([spec('sw_4be1907c55d2'), spec('sw_4be190ab71c8', 'Roses'), spec('sw_4be19030aa17', TITLE, 'closed'), spec('sw_4be190e9f0b4', 'Seeds', 'abandoned')], language)
    assert.deepEqual(marks(pane), { sw_4be1907c55d2: '…55d2', sw_4be190ab71c8: '', sw_4be19030aa17: '…aa17', sw_4be190e9f0b4: '' })
    assert.equal(mark(pane, 'sw_4be1907c55d2').getAttribute('title'), 'sw_4be1907c55d2', 'the hover has the whole id')
    assert.equal(row(pane, 'sw_4be1907c55d2').textContent.startsWith(`${TITLE} …55d2 `), true, 'the name of the row has it beside the title')
  })
}

test('the short id grows until it tells the listed twins apart, up to the whole id', async () => {
  const cases = [
    // One start, as ids made close together have.
    [['sw_302d108f18b0', 'sw_302d108f18b1', 'sw_302d108f1aaa'], ['…18b0', '…18b1', '…1aaa']],
    // One end: all twins grow together.
    [['sw_302d108f18b0', 'sw_302dffff18b0'], ['…8f18b0', '…ff18b0']],
    // One id is the end of the other.
    [['b0', 'sw_b0'], ['b0', '…w_b0']],
    [['abcdef', 'xabcdef'], ['abcdef', 'xabcdef']],
  ]
  for (const [ids, expected] of cases) {
    const { pane } = await openList(ids.map((id) => spec(id)))
    assert.deepEqual(ids.map((id) => textOf(mark(pane, id))), expected)
    await cleanup()
  }
})

test('forty twins that share the start or the end of their ids all show different short ids', async () => {
  const ids = Array.from({ length: 40 }, (_, i) => (i % 2 ? `sw_aaaa${String(i).padStart(4, '0')}bbbb` : `sw_aaaabbbb${String(i).padStart(4, '0')}`))
  const { pane } = await openList(ids.map((id, i) => spec(id, TITLE, i % 3 ? 'active' : 'closed')))
  const shown = ids.map((id) => textOf(mark(pane, id)))
  assert.equal(new Set(shown).size, 40)
  assert.equal(ids.every((id, i) => id.endsWith(shown[i].replace('…', ''))), true)
})

test('titles that differ only in spaces look the same, so they count as twins; Swarms without a title show their id once', async () => {
  const { pane } = await openList([spec('sw_00001111', 'Garden  checkout '), spec('sw_00002222'), spec('sw_00003333', ''), spec('sw_00004444', '')])
  assert.deepEqual(marks(pane), { sw_00001111: '…1111', sw_00002222: '…2222', sw_00003333: '', sw_00004444: '' })
})

test('the short id goes when the other Swarm with that title leaves the list', async () => {
  const { env, pane } = await openList([spec('sw_00001111'), spec('sw_00002222')])
  assert.equal(absent(row(pane, 'sw_00001111'), '[data-row-id]'), false)
  env.backend.removeSwarm('sw_00002222')
  await env.tick()
  assert.equal(absent(row(pane, 'sw_00001111'), '[data-row-id]'), true)
})

// -- the first screen ---------------------------------------------------------------------------

for (const [language, title] of [['en', 'No Swarms in this profile yet'], ['pt-BR', 'Ainda não há Swarms neste perfil']]) {
  test(`${language}: the empty screen reads its title before its picture, which stays above it on screen`, async () => {
    const { pane } = await openList([], language)
    const picture = pane.querySelector('img[data-empty-scene]')
    const heading = pane.querySelector('[data-empty-title]')
    assert.equal(textOf(heading), title)
    assert.equal(Boolean(heading.compareDocumentPosition(picture) & window.Node.DOCUMENT_POSITION_FOLLOWING), true)
    assert.equal(picture.parentElement.style.order, '-1')
  })
}

/** The colours of the runtime palette `block` of theme source `source`. */
const palette = (source, block) =>
  Object.fromEntries([...source.split(`${block}: {`)[1].split('}')[0].matchAll(/(\w+): '(#[0-9a-fA-F]+)'/g)].map((m) => m.slice(1)))
const builtCss = readdirSync(DESKTOP_CSS_DIR).filter((name) => name.endsWith('.css')).map((name) => readFileSync(path.join(DESKTOP_CSS_DIR, name), 'utf8')).join('\n')
const fillOf = (rule, name) => {
  const found = builtCss.match(rule)
  if (!found) throw new Error(`the built CSS has no rule for ${name}`)
  return found[1]
}

test('the words of the main button have at least 4.5:1 on its hover and pressed fills, in every shell and theme', async () => {
  // The host's own rules for a default button, from the built Desktop CSS. Classic fades the fill at rest.
  const faded = Number(fillOf(/\.hover\\:bg-primary\\\/90:hover\{background-color:color-mix\(in oklab, var\(--dt-primary\) (\d+)%, transparent\)\}/, 'the Classic hover')) / 100
  const statesOf = {
    portal: {
      hover: [fillOf(/\[data-variant=default\]:hover\{background-color:(var\([^;}]*\))\}/, 'the hover'), 1],
      pressed: [fillOf(/\[data-variant=default\]:active\{background-color:(var\([^;}]*\))\}/, 'the press'), 1],
    },
    classic: { hover: ['var(--dt-primary)', faded] },
  }
  const ink = fillOf(/\.text-primary-foreground,?[^{}]*\{color:(var\([^;}]*\))\}/, 'the words')
  const sources = {
    portal: readFileSync(path.join(DESKTOP_SRC, 'themes', 'portal.ts'), 'utf8'),
    classic: readFileSync(path.resolve(DESKTOP_DIR, '../shared/src/theme-presets.ts'), 'utf8').split('nous: {')[1],
  }
  const { pane } = await openList([])
  const button = pane.querySelector('[data-draft-action] button')
  assert.equal(button.getAttribute('data-variant') ?? 'default', 'default')
  assert.equal(/\[data-variant=default\]:(?:hover|active)\{[^}]*!important/.test(builtCss), false, 'the host does not force its fill')
  assert.equal(DESKTOP_THEME_DATA.modes.length, 4)
  for (const mode of DESKTOP_THEME_DATA.modes) {
    const shell = mode.shell ?? 'classic'
    const colours = palette(sources[shell], mode.dark ? 'darkColors' : 'colors')
    const seeds = { ...mode.seeds, '--theme-primary': colours.primary, '--dt-primary-foreground': colours.primaryForeground }
    withDesktopTheme({ ...mode, seeds }, () => {
      const page = resolveCssColor('var(--ui-bg-chrome)', button)
      for (const [state, [fill, alpha]] of Object.entries(statesOf[shell])) {
        // A fill of its own on the button wins over the host's rule in every state.
        const own = button.style.background
        const [r, g, b, a] = resolveCssColor(own || fill, button)
        const ratio = contrastRatio(resolveCssColor(ink, button), compositeOver([r, g, b, own ? a : a * alpha], page))
        assert.equal(ratio >= 4.5, true, `${mode.id} ${state}: ${ratio.toFixed(2)}:1`)
      }
    })
  }
})
