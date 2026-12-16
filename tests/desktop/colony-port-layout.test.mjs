// Colony port pure tests: table test, fit formula, overlap & cross-cell separation, and catalogs.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { PLUGIN_PATH } from './harness.mjs'
import { DIRS, K, approx, boxHexCross, boxSep, boxesOfCell, boxesOfHub } from './colony-port.mjs'

const plugin = await import(new URL(`file://${PLUGIN_PATH}`).href)
const { ANT_SIZES, MESSAGES, colonyLayout, colonyCellLayout, colonyHubLayout } = plugin

const TITLE_30 = 'Alpha beta gamma delta epsilon'
const makeMembers = (n) =>
  Array.from({ length: n }, (_, i) => ({
    name: `m-${i}`,
    state: i === 2 || i === 5 ? 'waiting' : i === 1 || i === 4 ? 'working' : 'done',
  }))

const expectedRank = (ms) => {
  const tier = (s) => (s === 'waiting' ? 0 : s === 'working' ? 1 : 2)
  return [...ms].sort((a, b) => tier(a.state) - tier(b.state)).map((m) => m.name)
}

test('pure table test across R = 17..108 and 1..13 Members matches band, ants, +N, spacing, titles, names and hub', () => {
  assert.equal(typeof colonyCellLayout, 'function', 'colonyCellLayout exported')
  assert.equal(typeof colonyHubLayout, 'function', 'colonyHubLayout exported')
  assert.deepEqual(ANT_SIZES.colonyQueen, { scale: 1.5, width: 66, height: 54, bare: true })

  const radii = [17, 18, 39, 40, 75, 76, 91, 92, 93, 94, 108]
  const counts = [1, 2, 3, 4, 7, 10, 13]

  for (const R of radii) {
    const band = R >= 76 ? 'full' : R >= 40 ? 'mid' : 'tiny'
    const showNames = R >= 92
    const hub = colonyHubLayout(R, { done: 3, total: 5, leadLabel: 'Coordinator', fullProgressText: '3 of 5 done' })
    const wantQ = band === 'full' ? ['colonyQueen', 66, 54, -0.12 * R] : band === 'mid' ? ['colonyLarge', 44, 36, -6] : R >= 26 ? ['colonyLarge', 44, 36, 0] : ['colony', 22, 18, 0]
    assert.deepEqual([hub.band, hub.queen.size, hub.queen.width, hub.queen.height], [band, wantQ[0], wantQ[1], wantQ[2]], `hub R=${R}`)
    approx(hub.queen.dy, wantQ[3], 1e-4, `hub queen dy R=${R}`)
    assert.equal(hub.textLines.length, band === 'full' ? 2 : band === 'mid' ? 1 : 0, `hub lines R=${R}`)
    assert.equal(hub.mutedBorder, band === 'tiny', `hub muted border R=${R}`)
    const hubNeeds = colonyHubLayout(R, { done: 1, total: 5, needsAttention: true, needsText: 'needs you' })
    if (band !== 'tiny') assert.equal(hubNeeds.textLines.at(-1).text, 'needs you', `hub needs R=${R}`)

    for (const n of counts) {
      const members = makeMembers(n)
      const ranked = expectedRank(members)
      const res = colonyCellLayout(R, members, TITLE_30, `1/${n}`, { done: 1, total: n })
      assert.deepEqual([res.band, res.showNames], [band, showNames], `R=${R} n=${n}`)

      if (band === 'tiny') {
        const pick = R >= 18 ? members.find((m) => m.state === 'waiting') ?? members.find((m) => m.state === 'working') : null
        assert.deepEqual(res.ants.map((a) => a.name), pick ? [pick.name] : [], `tiny pick R=${R} n=${n}`)
        assert.deepEqual([res.plusN, res.titleLines.length, res.count, res.slotSpacing], [null, 0, null, 0], `tiny fields R=${R} n=${n}`)
      } else if (band === 'mid') {
        const show = n > 3 ? 2 : n
        assert.deepEqual(res.ants.map((a) => a.name), ranked.slice(0, show), `mid order R=${R} n=${n}`)
        assert.equal(res.slotSpacing, 24, `mid spacing R=${R}`)
        assert.equal(res.plusN ? res.plusN.text : null, n > 3 ? `+${n - show}` : null, `mid +N R=${R} n=${n}`)
        assert.equal(res.titleLines.length, 1, `mid 1-line title R=${R}`)
        assert.ok(res.titleLines[0].text.length <= Math.floor((R + 8) / 6.2), `mid title clip R=${R}`)
        approx(res.count.dy, res.titleLines[0].dy + 12, 1e-4, `mid count dy R=${R}`)
      } else {
        const per = Math.max(2, Math.min(3, Math.floor((1.6 * R) / 50)))
        const cap = per * 2
        const show = n > cap ? cap - 1 : n
        assert.deepEqual(res.ants.map((a) => a.name), ranked.slice(0, show), `full order R=${R} n=${n}`)
        approx(res.slotSpacing, Math.min(58, (1.66 * R) / per), 1e-4, `full spacing R=${R}`)
        assert.equal(res.plusN ? res.plusN.text : null, n > cap ? `+${n - show}` : null, `full +N R=${R} n=${n}`)
        assert.equal(res.titleLines.length, 2, `full 2-line title R=${R}`)
        assert.equal(res.titleLines[1].text.endsWith('…'), true, `full ellipsis R=${R}`)
        approx(res.titleLines[0].dy, -K * R + 20, 1e-4, `full title y R=${R}`)
        approx(res.count.dy, res.titleLines[0].dy + res.titleLines.length * 14, 1e-4, `full count dy R=${R}`)
        assert.equal(res.count.fontSize, 11, `full count font R=${R}`)
      }
    }
  }
  const longWord = colonyCellLayout(92, makeMembers(1), 'Superlongsinglewordthatoverflows', '0/1')
  assert.equal(longWord.titleLines[0].text.length <= 15 && longWord.titleLines[0].text.endsWith('…'), true, 'long-word cut deviation')
})

test('fit formula holds for 1, 4, 8 and 19 cells at W = 336..876 with every hex inside the map', () => {
  const spanByCount = { 1: 2, 4: 5, 8: 8, 19: 8 }
  for (const count of [1, 4, 8, 19]) {
    const ids = Array.from({ length: count }, (_, i) => (i === 18 ? 'other' : `thread-${i}`))
    for (const W of [336, 356, 360, 380, 566, 876]) {
      const l = colonyLayout(ids, W)
      const wantFit = (W - 8) / spanByCount[count]
      const wantGap = wantFit < 44 ? 3 : 7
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

// Boxes of a cell, each ant box and its name box tagged with its row (`upper` or `lower`) and, for the
// outer ants of a row of two or more, the side it sits on (-1 left, 1 right; 0 otherwise).
// `boxesOfCell` lists the ant and name boxes in the order of `res.ants`.
function cellBoxes(res) {
  const boxes = boxesOfCell(res)
  const antBoxes = boxes.filter((box) => box.kind === 'ant')
  const nameBoxes = boxes.filter((box) => box.kind === 'name')
  const upperY = Math.min(...res.ants.map((ant) => ant.dy))
  res.ants.forEach((ant, k) => {
    const row = res.ants.filter((other) => other.dy === ant.dy)
    const outerDx = Math.max(...row.map((other) => Math.abs(other.dx)))
    const tag = { row: ant.dy === upperY ? 'upper' : 'lower', side: row.length > 1 && Math.abs(ant.dx) === outerDx ? Math.sign(ant.dx) : 0 }
    Object.assign(antBoxes[k], tag)
    if (nameBoxes[k]) Object.assign(nameBoxes[k], tag)
  })
  return boxes
}

// The ticket's own-hex crossing limits, exact: anything beyond them fails.
function ownHexLimit(R, members, box) {
  const sixLowerOuter = members === 6 && R >= 93.75 && box.row === 'lower' && box.side !== 0
  if (sixLowerOuter && box.kind === 'ant') return 12.3
  if (sixLowerOuter && box.kind === 'name') return 24.0
  return box.kind === 'ant' && R >= 40 && R < 50 ? 7 :
    box.kind === 'plusN' && R >= 40 && R < 50 ? 3.3 :
    box.kind === 'ant' && R >= 76 && R < 86 ? 9.9 :
    box.kind === 'name' && R >= 92 ? (R >= 108 ? 3.5 : 10.5) : 0
}

// The two allowed cross-cell overlaps (ticket, third amendment), per gap between cells: from R 93.75, a
// 6-Member cell's outer lower name or outer lower ant over the facing outer upper ant of a neighbour
// holding 4 or more Members on the 6-Member cell's lower-right (dq 1, dr 0) or lower-left (dq -1, dr 1)
// side. `[dq, dr]` points from the 6-Member cell to the neighbour. Returns the limit, or null when the
// pair is not one of the two.
const NEIGHBOUR_LIMITS = { name: { 7: 7.9, 3: 10.9 }, ant: { 7: 1.9, 3: 4.9 } }
function neighbourOverlapLimit(R, gap, six, lower, other, ant, [dq, dr]) {
  const lowerSide = (dq === 1 && dr === 0) || (dq === -1 && dr === 1)
  const facing = lower.side === dq && ant.side === -dq
  const allowed = R >= 93.75 && six.members === 6 && other.members >= 4 && lowerSide && facing &&
    lower.kind in NEIGHBOUR_LIMITS && lower.row === 'lower' && ant.kind === 'ant' && ant.row === 'upper'
  return allowed ? NEIGHBOUR_LIMITS[lower.kind][gap] : null
}

const cellBoxSets = (R, counts) => [
  ...counts.map((n) => ({ id: `n=${n}`, members: n, boxes: cellBoxes(colonyCellLayout(R, makeMembers(n), TITLE_30, `1/${n}`)) })),
  { id: 'hub', members: 0, boxes: boxesOfHub(colonyHubLayout(R, { done: 3, total: 5, leadLabel: 'Coordinator', fullProgressText: '3 of 5 done' })) },
]

function assertOwnCell(R, sets) {
  for (const s of sets) {
    for (let i = 0; i < s.boxes.length; i += 1) {
      const a = s.boxes[i]
      const cross = boxHexCross(R, a)
      if (cross > 0) {
        const limit = ownHexLimit(R, s.members, a)
        assert.ok(cross <= limit, `R=${R} ${s.id} ${a.kind} hex crossing ${cross.toFixed(6)} > ${limit}`)
      }
      for (let j = i + 1; j < s.boxes.length; j += 1) {
        const b = s.boxes[j]
        const sep = boxSep(a, b)
        if (a.kind === 'name' && b.kind === 'name' && R >= 93.75 && R <= 101.2) {
          assert.ok(-sep <= 4.13, `R=${R} ${s.id} name overlap ${(-sep).toFixed(3)} > 4.13`)
        } else {
          assert.ok(sep >= -1e-4, `R=${R} ${s.id} ${a.kind}/${b.kind} overlap ${(-sep).toFixed(2)}`)
        }
      }
    }
  }
}

test('no overlap and zero cross-cell collision across table sizes and acceptance zoom steps within exact limits', () => {
  const radii = [17, 18, 39, 39.5, 40, 40.5, 62.1, 66.1, 75, 76, 91, 92, 93, 93.75, 94, 96, 99.4, 101.2, 105.8, 108]
  const counts = [1, 2, 3, 4, 6, 7, 10, 13]
  let worstCrossSep = Infinity
  let worstNeighbourOverlap = 0

  // Exact boundary check at R = 93.75 (where per jumps 2 -> 3): full-width name overlap <= 4.13 px.
  const b9375 = boxesOfCell(colonyCellLayout(93.75, makeMembers(3), TITLE_30, '1/3')).filter((b) => b.kind === 'name')
  assert.ok(-boxSep(b9375[0], b9375[1]) <= 4.13, 'R=93.75 name overlap <= 4.13 px')

  for (const R of radii) {
    const sets = cellBoxSets(R, counts)
    assertOwnCell(R, sets)
    for (const gap of [3, 7]) {
      const G = R + gap / 2
      for (const s1 of sets) {
        for (const [dq, dr] of DIRS) {
          const [ox, oy] = [1.5 * dq * G, 2 * K * (dr + dq / 2) * G]
          for (const s2 of sets) {
            for (const a of s1.boxes) {
              for (const b of s2.boxes) {
                const sep = boxSep(a, { x1: b.x1 + ox, y1: b.y1 + oy, x2: b.x2 + ox, y2: b.y2 + oy })
                const allowance =
                  neighbourOverlapLimit(R, gap, s1, a, s2, b, [dq, dr]) ?? neighbourOverlapLimit(R, gap, s2, b, s1, a, [-dq, -dr])
                if (allowance !== null) {
                  if (-sep > worstNeighbourOverlap) worstNeighbourOverlap = -sep
                  assert.ok(-sep <= allowance, `neighbour overlap R=${R} gap=${gap} ${s1.id}/${s2.id} ${a.kind}/${b.kind}: ${(-sep).toFixed(6)} > ${allowance}`)
                  continue
                }
                if (sep < worstCrossSep) worstCrossSep = sep
                assert.ok(sep > 0, `cross-cell collision R=${R} gap=${gap} ${s1.id}/${s2.id} ${a.kind}/${b.kind}: ${sep}`)
              }
            }
          }
        }
      }
    }
  }
  assert.ok(worstCrossSep > 0, `worst cross-cell separation must be positive: ${worstCrossSep}`)
  // The neighbour case is reached: the placement above does produce the allowed pair.
  assert.ok(worstNeighbourOverlap > 0, `the 6-Member neighbour pair must be exercised: ${worstNeighbourOverlap}`)
})

test('own-hex limits and in-cell overlap hold between the listed radii (R in 0.25 px steps, 1..13 Members)', () => {
  const counts = Array.from({ length: 13 }, (_, i) => i + 1)
  const ranges = [[40, 49.75], [76, 85.75], [92, 108]]
  for (const [from, to] of ranges) {
    for (let R = from; R <= to; R += 0.25) assertOwnCell(R, cellBoxSets(R, counts))
  }
})

test('new Colony catalog keys exist in en and pt-BR with matching placeholders and removed legacy crowd keys are gone', () => {
  const ph = (s) => [...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort()
  const added = [
    'colony.needsYou', 'colony.noTasks', 'colony.zoomGroup', 'colony.openMember',
    'colony.tally.threads', 'colony.tally.threads.one', 'colony.tally.working', 'colony.tally.waiting',
    'colony.tally.done', 'colony.tally.done.one',
    'colony.legend.swatchWorking', 'colony.legend.swatchWaiting', 'colony.legend.swatchDone',
  ]
  for (const key of added) {
    assert.equal(typeof MESSAGES.en[key], 'string', `en ${key}`)
    assert.equal(typeof MESSAGES['pt-BR'][key], 'string', `pt-BR ${key}`)
    assert.deepEqual(ph(MESSAGES['pt-BR'][key]), ph(MESSAGES.en[key]), `placeholders ${key}`)
  }
  for (const gone of ['colony.zoomToCell', 'colony.crowd.summary', 'colony.crowd.summary.one', 'colony.showAllLinks']) {
    assert.equal(gone in MESSAGES.en, false, `en removed ${gone}`)
    assert.equal(gone in MESSAGES['pt-BR'], false, `pt-BR removed ${gone}`)
  }
})
