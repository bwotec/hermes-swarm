// Going to Replay and back leaves the legend of a narrow Colony as a fresh pane draws it.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import { cleanup, click, member, textOf } from './harness.mjs'
import { openGraph, req } from './colony-port.mjs'

const cleanups = []
afterEach(async () => {
  await cleanup()
  for (const fn of cleanups.splice(0).reverse()) fn()
})

const NARROW = 230 // the cells carry no text, so the legend adds the colour swatches
const members = [
  member('coordinator', { role: 'coordinator' }),
  ...Array.from({ length: 8 }, (_, i) => member(`m-${i}`, { option_hint: `route-${i}`, status: 'working' })),
]
const posts = [1, 2, 3].map((n) => ({ author: 'coordinator', text: `Post ${n}.`, mentions: [], mention_all: false }))
const legend = (pane) =>
  [...req(pane, '[data-colony-legend]').querySelectorAll('[data-colony-legend-item], [data-colony-legend-swatch]')].map((el) =>
    [el.getAttribute('data-colony-legend-item') ?? `swatch ${el.getAttribute('data-colony-legend-swatch')}`, textOf(el).trim()].join(': '),
  )
const go = (pane, name) => click(req(pane, `[data-replay-control="${name}"]`))

for (const language of ['en', 'pt-BR']) {
  test(`the narrow legend is that of a fresh pane after each step to Replay and back (${language})`, async () => {
    const open = (width) => openGraph({ members, posts }, cleanups, { language, width })
    // Fresh lists: Live opened narrow, and Replay entered while wide, where the legend has the Must act swatch alone.
    const wide = await open(1107)
    await go(wide.pane, 'start')
    await wide.stage.resize(NARROW)
    const replay = legend(wide.pane)
    await cleanup()

    const { pane } = await open(NARROW)
    const live = legend(pane)
    assert.equal(live.filter((entry) => entry.startsWith('swatch ')).length, 4, 'the narrow legend has four swatches')
    assert.equal(live.length, replay.length + 4, 'Replay draws no waits-on arrow, no question mark, no Stuck mark and no outline')
    for (const round of [1, 2]) {
      await go(pane, 'start')
      assert.deepEqual(legend(pane), replay, `round ${round}, Replay`)
      await go(pane, 'live')
      assert.deepEqual(legend(pane), live, `round ${round}, Live`)
    }
  })
}
