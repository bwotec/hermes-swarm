// Colony port pure tests: the fit formula of the map, and the catalogs. The cells are in colony-engine-591.test.mjs.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { PLUGIN_PATH } from './harness.mjs'
import { approx } from './colony-port.mjs'

const plugin = await import(new URL(`file://${PLUGIN_PATH}`).href)
const { MESSAGES, colonyLayout } = plugin

test('fit formula holds for 1, 4, 8 and 19 cells at W = 336..876 with every hex inside the map', () => {
  const spanByCount = { 1: 2, 4: 5, 8: 8, 19: 8 }
  for (const count of [1, 4, 8, 19]) {
    const ids = Array.from({ length: count }, (_, i) => (i === 18 ? 'other' : `thread-${i}`))
    for (const W of [336, 356, 360, 380, 566, 876]) {
      const l = colonyLayout(ids, W)
      const wantFit = (W - 8) / spanByCount[count]
      const wantGap = Math.max(3, Math.min(7, 2 * wantFit - 85))
      const wantR = Math.max(12, Math.min(108, wantFit - wantGap / 2))
      approx(l.fit, wantFit, 1e-4, `c=${count} W=${W} fit`)
      assert.equal(l.gap, wantGap, `c=${count} W=${W} gap`)
      approx(l.fitRadius, wantR, 1e-4, `c=${count} W=${W} fitRadius`)
      approx(l.R, wantR, 1e-4, `c=${count} W=${W} R`)
      for (const hex of [l.hub, ...l.cells]) {
        for (let k = 0; k < 6; k += 1) {
          const vx = hex.x + l.R * Math.cos((Math.PI / 3) * k)
          const vy = hex.y + l.R * Math.sin((Math.PI / 3) * k)
          assert.ok(vx >= -1e-4 && vx <= l.width + 1e-4, `c=${count} W=${W} ${hex.id} vx=${vx}`)
          assert.ok(vy >= -1e-4 && vy <= l.height + 1e-4, `c=${count} W=${W} ${hex.id} vy=${vy}`)
        }
      }
    }
  }
})

test('new Colony catalog keys exist in en and pt-BR with matching placeholders and removed legacy crowd keys are gone', () => {
  const ph = (s) => [...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort()
  const added = [
    'colony.needsYou', 'colony.jobMembers', 'colony.moreJobs', 'colony.moreJobs.one', 'colony.zoomGroup', 'colony.openMember',
    'colony.tally.jobs', 'colony.tally.jobs.one', 'colony.tally.working', 'colony.tally.waiting',
    'colony.tally.done', 'colony.tally.done.one',
    'colony.tally.mustAct', 'colony.tally.mustAct.one', 'colony.legend.markStuck', 'colony.legend.swatchMustAct',
    'colony.legend.swatchWorking', 'colony.legend.swatchWaiting', 'colony.legend.swatchDone',
  ]
  for (const key of added) {
    assert.equal(typeof MESSAGES.en[key], 'string', `en ${key}`)
    assert.equal(typeof MESSAGES['pt-BR'][key], 'string', `pt-BR ${key}`)
    assert.deepEqual(ph(MESSAGES['pt-BR'][key]), ph(MESSAGES.en[key]), `placeholders ${key}`)
  }
  for (const gone of [
    'colony.zoomToCell', 'colony.crowd.summary', 'colony.crowd.summary.one', 'colony.showAllLinks',
    'colony.noTasks', 'colony.tally.threads', 'colony.tally.threads.one', 'colony.other', 'colony.review',
  ]) {
    assert.equal(gone in MESSAGES.en, false, `en removed ${gone}`)
    assert.equal(gone in MESSAGES['pt-BR'], false, `pt-BR removed ${gone}`)
  }
})
