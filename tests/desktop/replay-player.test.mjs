// The Replay player: its pace at every speed, the step since the previous post, the caption's own scroll
// space, and Play as the main button.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import { DESKTOP_THEME_DATA, compositeOver, contrastRatio, resolveCssColor, withDesktopTheme } from './theme-contrast.mjs'
import { PLUGIN_PATH, absent, button, cleanup, click, member, openPane, setup, textOf, type } from './harness.mjs'

const { replayDelay } = await import(new URL(`file://${PLUGIN_PATH}`).href)

afterEach(cleanup)

const T = 1_800_000_000 // 2027-01-15 05:00:00 in the harness zone
const members = [member('coordinator', { role: 'coordinator' }), member('impl-1')]
const req = (root, sel) => {
  const el = root.querySelector(sel)
  if (!el) throw new Error(`missing element: ${sel}`)
  return el
}
const ctrl = (pane, name) => req(pane, `[data-replay-control="${name}"]`)
const summary = (pane) => textOf(req(pane, '[data-graph-summary]'))
const seek = (pane, k) => type(req(pane, '[data-replay-slider]'), String(k))

async function openGraph({ offsets = [0, 12, 247, 3900], texts = {}, language = 'en' } = {}) {
  const posts = offsets.map((_, i) => ({ author: i % 2 ? 'impl-1' : 'coordinator', text: texts[i + 1] ?? `step ${i + 1}` }))
  const env = await setup({ language, now: T + 2 * 3600, swarms: [{ id: 'sw1', title: 'Ship', members, posts }] })
  const sw = env.backend.swarm('sw1')
  sw.created_at = T - 60
  offsets.forEach((sec, i) => {
    sw.posts[i].created_at = T + sec
  })
  const pane = await openPane(env)
  await click(button(pane, /Ship/))
  await env.tick()
  await click(req(pane, '[data-tab="graph"]'))
  return { env, pane }
}

// One minute of the Swarm plays in one second at 1×; no step is shorter than 150 ms or longer than 2 s.
for (const [gap, bySpeed] of [
  [0, { 0.5: 150, 1: 150, 2: 150, 4: 150 }],
  [30, { 0.5: 1000, 1: 500, 2: 250, 4: 150 }],
  [7200, { 0.5: 2000, 1: 2000, 2: 2000, 4: 2000 }],
]) {
  test(`real time holds a gap of ${gap} s between the shortest and the longest step at every speed`, () => {
    for (const [speed, want] of Object.entries(bySpeed)) {
      assert.equal(replayDelay({ created_at: T }, { created_at: T + gap }, { pacing: 'real', speed: Number(speed) }), want, `${speed}×`)
    }
  })
}

test('even pace and the hold before the first post are as before', () => {
  const pair = [{ created_at: T }, { created_at: T + 7200 }]
  assert.deepEqual([0.5, 1, 2, 4, 8].map((speed) => replayDelay(...pair, { speed })), [2800, 1400, 700, 350, 175])
  for (const pacing of ['even', 'real']) assert.equal(replayDelay(null, pair[0], { pacing, speed: 4 }), 300)
})

test('a line of its own says how long after the previous post, in both languages; the first post keeps it empty', async () => {
  for (const [language, lines] of [
    ['en', ['0 of 4', '1 of 4 · #1 at 5:00 AM (+0 s)', '2 of 4 · #2 at 5:00 AM (+12 s) 12 s after #1', '3 of 4 · #3 at 5:04 AM (+4 min 07 s) 3 min 55 s after #2', '4 of 4 · #4 at 6:05 AM (+1 h 05 min) 1 h 00 min after #3']],
    ['pt-BR', ['0 de 4', '1 de 4 · #1 às 05:00 (+0 s)', '2 de 4 · #2 às 05:00 (+12 s) 12 s depois do #1', '3 de 4 · #3 às 05:04 (+4 min 07 s) 3 min 55 s depois do #2', '4 de 4 · #4 às 06:05 (+1 h 05 min) 1 h 00 min depois do #3']],
  ]) {
    const { pane } = await openGraph({ language })
    await click(ctrl(pane, 'start'))
    for (const [k, line] of lines.entries()) {
      await seek(pane, k)
      assert.equal(summary(pane), line)
      const step = req(pane, '[data-graph-summary] [data-replay-step]')
      assert.deepEqual([step.style.flexBasis, step.textContent.length > 0], ['100%', true], 'the line is there on every frame, so the map stays in place')
      assert.equal(req(pane, '[data-replay-slider]').getAttribute('aria-valuetext'), line)
    }
    await cleanup()
  }
})

for (const view of ['colony', 'mentions']) {
  test(`a caption scrolls inside the space the ${view} view leaves, and each post starts at its top`, async () => {
    const { pane } = await openGraph({ texts: { 2: 'long '.repeat(600), 3: 'short' } })
    await click(req(pane, `[data-graph-view="${view}"]`))
    await seek(pane, 2)
    const root = req(pane, '[data-graph-tab]')
    const slot = req(pane, '[data-replay-caption-slot]')
    const caption = req(slot, '[data-replay-caption]')
    assert.equal(slot.parentElement === root, true, 'the slot shares the column with the map and the controls')
    // The Graph fills the panel; the slot takes what is left of it and never follows the text.
    assert.deepEqual([root.style.flexGrow, root.style.flexShrink, root.style.flexBasis], ['1', '0', 'auto'])
    assert.deepEqual([slot.style.flexGrow, slot.style.flexShrink, parseFloat(slot.style.flexBasis), parseFloat(slot.style.minHeight) > 0], ['1', '1', 0, true])
    assert.deepEqual([slot.style.display, slot.style.flexDirection], ['flex', 'column'])
    // The card is as tall as its text up to the slot, then it scrolls.
    assert.deepEqual([caption.style.flexGrow, caption.style.flexShrink, parseFloat(caption.style.minHeight), caption.style.overflowY], ['0', '1', 0, 'auto'])
    const transport = req(pane, '[data-replay-transport]')
    assert.equal(slot.contains(transport), false)

    caption.scrollTop = 400
    const chip = req(caption, '[data-replay-caption-seq]')
    chip.focus()
    await seek(pane, 3)
    const next = req(pane, '[data-replay-caption]')
    assert.deepEqual([next.getAttribute('data-seq'), next.scrollTop], ['3', 0])
    assert.equal(pane.ownerDocument.activeElement === req(next, '[data-replay-caption-seq]'), true, 'focus in the caption stays')
    await click(ctrl(pane, 'live'))
    assert.equal(absent(pane, '[data-replay-caption-slot]'), true)
  })
}

test('a poll leaves the place in a long caption alone', async () => {
  const { env, pane } = await openGraph({ texts: { 2: 'long '.repeat(600) } })
  await seek(pane, 2)
  const caption = req(pane, '[data-replay-caption]')
  caption.scrollTop = 400
  env.backend.addPost('sw1', { author: 'impl-1', text: 'more' })
  await env.tick()
  assert.equal(req(pane, '[data-replay-caption]').scrollTop, 400)
})

test('Play carries the brand fill of the theme, the other buttons do not, and a disabled Play looks as the rest', async () => {
  const { pane } = await openGraph()
  const fill = (name) => ctrl(pane, name).style.background
  assert.match(fill('play'), /--portal-surface-brand, var\(--ui-accent\)/)
  assert.match(ctrl(pane, 'play').style.color, /--portal-text-on-brand/)
  for (const name of ['start', 'back', 'forward']) assert.doesNotMatch(fill(name), /brand/)
  await click(ctrl(pane, 'play'))
  assert.equal(ctrl(pane, 'play').getAttribute('aria-label'), 'Pause')
  assert.match(fill('play'), /brand/)
  await cleanup()

  const empty = await openGraph({ offsets: [] })
  assert.equal(ctrl(empty.pane, 'play').getAttribute('aria-disabled'), 'true')
  assert.equal(ctrl(empty.pane, 'play').style.background, ctrl(empty.pane, 'start').style.background)
})

for (const mode of DESKTOP_THEME_DATA.modes) {
  test(`the icon of Play stands out from its fill (${mode.id})`, async () => {
    const { pane } = await openGraph()
    const play = ctrl(pane, 'play')
    withDesktopTheme(mode, () => {
      const stage = resolveCssColor('var(--theme-background-seed)', play)
      const fill = compositeOver(resolveCssColor(play.style.background, play), stage)
      const icon = compositeOver(resolveCssColor(play.style.color, play), fill)
      assert.ok(contrastRatio(icon, fill) >= 3, `icon ${contrastRatio(icon, fill).toFixed(2)}:1`)
    })
  })
}
