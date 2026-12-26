// The number of a joined line in the mounted Colony: it covers no ant, no `+N` and not its whole line, or it is left out.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import { cleanup, member, textOf } from './harness.mjs'
import { buttonBox, openGraph, req } from './colony-port.mjs'

const cleanups = []
afterEach(async () => {
  await cleanup()
  for (const fn of cleanups.splice(0).reverse()) fn()
})

const overlap = (a, b) => Math.min(a.x2, b.x2) - Math.max(a.x1, b.x1) > 0 && Math.min(a.y2, b.y2) - Math.max(a.y1, b.y1) > 0

test('a message of a drawn Member to two Members behind the +N of its own cell keeps its number off both', async () => {
  const members = [
    member('coordinator', { role: 'coordinator' }),
    ...Array.from({ length: 15 }, (_, i) => member(`w-${i}`, { option_hint: i <= 7 ? 'code' : `route-${i}`, status: 'working' })),
  ]
  const { pane, env, stage } = await openGraph({ members, posts: [{ author: 'coordinator', text: 'go' }] }, cleanups, { width: 330 })
  env.backend.addPost('sw1', { author: 'w-0', text: '@w-6 @w-7 ping' })
  await env.tick()
  let shown = 0
  for (const width of [330, 344, 350, 372, 399, 460, 588, 720, 963]) {
    await stage.resize(width)
    const beam = req(pane, '[data-beam]')
    assert.equal(beam.getAttribute('data-link-count'), '2', `${width} px: the line stands for two`)
    const number = pane.querySelector('[data-colony-line-count]')
    if (!number) continue
    shown += 1
    assert.equal(textOf(number), '2')
    const rect = req(number, 'rect')
    const [x1, y1, w, h] = ['x', 'y', 'width', 'height'].map((name) => Number(rect.getAttribute(name)))
    const box = { x1, y1, x2: x1 + w, y2: y1 + h }
    for (const ant of pane.querySelectorAll('[data-colony-ant]')) {
      assert.equal(overlap(box, buttonBox(ant)), false, `${width} px: the number is on ${ant.getAttribute('data-colony-ant')}`)
    }
    const more = req(pane, '[data-colony-label="job:Coder"] [data-colony-overflow]')
    const [mx, my, half] = [Number(more.getAttribute('x')), Number(more.getAttribute('y')), textOf(more).length * 3]
    assert.equal(overlap(box, { x1: mx - half, y1: my - 7, x2: mx + half, y2: my }), false, `${width} px: the number is on +N`)
    const ends = [...req(beam, 'path').getAttribute('d').matchAll(/(-?[\d.]+) (-?[\d.]+)/g)].map((m) => [Number(m[1]), Number(m[2])])
    assert.equal(ends.some(([x, y]) => x < box.x1 || x > box.x2 || y < box.y1 || y > box.y2), true, `${width} px: the whole line is under the number`)
  }
  assert.ok(shown >= 3, `shown at ${shown} widths`)
})
