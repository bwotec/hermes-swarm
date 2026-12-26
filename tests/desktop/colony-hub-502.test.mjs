// The Colony hub says Needs you while the Lead waits for the operator, and a cell's `+N` target never
// takes a click inside a drawn ant's box. Never pass a DOM node, document, or window to assert.*.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import { absent, cleanup, click, member, textOf, type } from './harness.mjs'
import { openGraph, req } from './colony-port.mjs'

const cleanups = []
afterEach(async () => {
  await cleanup()
  for (const fn of cleanups.splice(0).reverse()) fn()
})

const T = 1_800_000_000
const ATTENTION = 'var(--portal-status-attention, var(--ui-status-warning))'
const COPY = {
  en: { needs: 'needs you', mid: '0/4', waiting: 'Waiting for you' },
  'pt-BR': { needs: 'precisa de você', mid: '0/4', waiting: 'Aguardando você' },
}

// -- The hub during Needs you -----------------------------------------------------------------

const lead = () => member('coordinator', { role: 'coordinator', run_state: 'running', status: 'working', rule: 'run_active' })
const ROUTES = ['code', 'review', 'qa', 'design']
const stall = (needsYou) => ({
  stalled: needsYou,
  reason: 'no_activity',
  next_actor: 'coordinator',
  needs_you: needsYou,
  idle_seconds: 900,
  threshold_seconds: 600,
})
// Four workers, each on its own route: the hub has a radius of 108 px at 876 px and of 74.9 px at 400 px.
const hubSwarm = ({ needsYou = true, leadEnded = false } = {}) => ({
  members: [lead(), ...ROUTES.map((route, i) => member(`m-${i + 1}`, { option_hint: route, state: 'working' }))],
  stall: stall(needsYou),
  lead_ended: leadEnded,
})
const SIZES = [
  ['large', 876],
  ['small', 400],
]

// The hub's text lines as `kind|text|fill|weight`, where kind is title or count.
const hubLines = (pane) =>
  [...req(pane, '[data-colony-label="hub"]').querySelectorAll('text')].map(
    (el) => `${el.hasAttribute('data-colony-title') ? 'title' : 'count'}|${textOf(el)}|${el.style.fill}|${el.style.fontWeight}`,
  )
const countLine = (pane) => hubLines(pane).find((line) => line.startsWith('count|')) ?? null
const hubTooltip = (pane) => textOf(req(pane, '[data-colony-cell="hub"] > title'))
const queenTip = (pane) => req(pane, '[data-colony-ant="coordinator"]').getAttribute('title')

for (const [language, copy] of Object.entries(COPY)) {
  for (const [size, width] of SIZES) {
    test(`a live Swarm whose Stall needs you shows Needs you with the warning style in the ${size} hub (${language})`, async () => {
      const { pane } = await openGraph(hubSwarm(), cleanups, { language, width })
      assert.equal(hubLines(pane).length, 2, `the ${size} hub has its name and one line under it`)
      assert.equal(countLine(pane), `count|${copy.needs}|${ATTENTION}|500`)
      assert.equal(hubTooltip(pane).endsWith(` · ${copy.needs}`), true, 'the hub tooltip says Needs you')
      assert.equal(queenTip(pane).endsWith(` · ${copy.waiting}`), true, 'the queen keeps its Waiting for you words')
    })

    test(`with the Lead ended or no Needs you the ${size} hub shows progress, as before (${language})`, async () => {
      for (const spec of [hubSwarm({ leadEnded: true }), hubSwarm({ needsYou: false })]) {
        const { pane } = await openGraph(spec, cleanups, { language, width })
        assert.equal(countLine(pane)?.split('|')[1], copy.mid)
        assert.equal(countLine(pane)?.split('|')[2] === ATTENTION, false, 'no warning style')
        assert.equal(hubTooltip(pane).includes(copy.needs), false, 'no Needs you in the hub tooltip')
        await cleanup()
        for (const fn of cleanups.splice(0).reverse()) fn()
      }
    })
  }
}

test('in Replay the hub draws no Needs you, even while the live Stall needs you', async () => {
  const swarm = {
    ...hubSwarm(),
    posts: [
      { author: 'coordinator', kind: 'brief', text: 'Build it @m-1' },
      { author: 'm-1', text: '[done] built' },
    ],
  }
  const { pane } = await openGraph(swarm, cleanups, { width: 876 })
  assert.equal(countLine(pane)?.split('|')[1], COPY.en.needs, 'live: Needs you')
  await click(req(pane, '[data-replay-control="start"]'))
  await type(req(pane, '[data-replay-slider]'), '1')
  const line = countLine(pane)
  assert.equal(line === null || (line.split('|')[1] !== COPY.en.needs && line.split('|')[2] !== ATTENTION), true, `Replay hub line: ${line}`)
  assert.equal(hubTooltip(pane).includes(COPY.en.needs), false, 'no Needs you in the Replay hub tooltip')
})

// -- The `+N` target and the ants next to it ---------------------------------------------------

// Seven Coders: the two oldest are delivered, so they fold into +N.
const awaiting = {
  run_state: 'stopped',
  status: 'done',
  rule: 'latest_post_done',
  state: 'awaiting_verdict',
  verdict: { kind: 'none', seq: null, by: [], pending: ['reviewer-1'] },
  waiting_on: ['reviewer-1'],
  last_post_seq: 2,
}
const sevenCoders = () => {
  const members = [lead(), member('reviewer-1', { role: 'verifier', option_hint: 'review', created_at: T, state: 'working' })]
  for (let i = 1; i <= 7; i += 1) {
    members.push(member(`coder-${i}`, { option_hint: 'code', created_at: T + i * 10, ...(i <= 2 ? awaiting : { state: 'working' }) }))
  }
  return { members }
}

// The box an absolutely placed button covers, from its inline width, height and transform
// (translate, then an optional scale about its centre).
const boxOf = (el) => {
  const w = parseFloat(el.style.width)
  const h = parseFloat(el.style.height)
  const tr = /translate\((-?[\d.]+)px, (-?[\d.]+)px\)/.exec(el.style.transform)
  assert.equal(Number.isFinite(w) && Number.isFinite(h) && tr !== null, true, `box of ${el.style.cssText}`)
  const sc = /scale\(([\d.]+)\)/.exec(el.style.transform)
  const s = sc ? Number(sc[1]) : 1
  const cx = Number(tr[1]) + w / 2
  const cy = Number(tr[2]) + h / 2
  return { x1: cx - (w * s) / 2, y1: cy - (h * s) / 2, x2: cx + (w * s) / 2, y2: cy + (h * s) / 2 }
}
const overlapArea = (a, b) => Math.max(0, Math.min(a.x2, b.x2) - Math.max(a.x1, b.x1)) * Math.max(0, Math.min(a.y2, b.y2) - Math.max(a.y1, b.y1))
const layerOf = (el) => Number.parseInt(el.style.zIndex, 10) || 0

for (const width of [876, 600, 400, 300]) {
  test(`with seven Coders at ${width} px no drawn ant loses area to the +N target, which still opens the cell card`, async () => {
    const { pane } = await openGraph(sevenCoders(), cleanups, { width })
    const layer = req(pane, '[data-colony-ants]')
    const children = [...layer.children]
    const ants = children.filter((el) => el.hasAttribute('data-colony-ant'))
    const tips = children.filter((el) => el.hasAttribute('data-colony-overflow-tip'))
    assert.equal(tips.length, 1, 'one +N target')
    assert.equal(ants.length > 0, true, 'ants drawn')
    const lost = []
    for (const ant of ants) {
      for (const tip of tips) {
        const area = overlapArea(boxOf(ant), boxOf(tip))
        if (area === 0) continue
        const antWins =
          layerOf(ant) > layerOf(tip) || (layerOf(ant) === layerOf(tip) && children.indexOf(ant) > children.indexOf(tip))
        if (!antWins) lost.push(`${ant.getAttribute('data-colony-ant')}:${area.toFixed(1)}`)
      }
    }
    assert.deepEqual(lost, [], 'ant area taken by the +N target')
    // A layer above its neighbours stays inside the map: the ant layer is its own stacking context.
    if (children.some((el) => layerOf(el) !== 0)) assert.equal(layer.style.isolation, 'isolate')

    const tip = tips[0]
    const badge = textOf(req(pane, '[data-colony-label="job:Coder"] [data-colony-overflow]'))
    assert.equal(`+${tip.getAttribute('title').split('\n').length}`, badge, 'the tooltip lists every folded Member')
    assert.equal(tip.getAttribute('title').includes('@coder-1'), true, 'the oldest delivered Coder is folded')
    assert.equal(tip.getAttribute('aria-label'), tip.getAttribute('title').split('\n').join('; '))
    await click(tip)
    assert.equal(absent(pane, '[data-colony-card="job:Coder"]'), false, 'the badge opens the cell card')
  })
}

test('the map keeps its button order: ants first, then each +N target', async () => {
  const { pane } = await openGraph(sevenCoders(), cleanups, { width: 876 })
  const order = [...req(pane, '[data-colony-ants]').children].map(
    (el) => el.getAttribute('data-colony-ant') ?? `+N:${el.getAttribute('data-colony-overflow-tip')}`,
  )
  assert.equal(order.at(-1), '+N:job:Coder')
  assert.equal(order.slice(0, -1).every((name) => !name.startsWith('+N:')), true, order.join(','))
  assert.equal(
    [...req(pane, '[data-colony-ants]').children].some((el) => el.hasAttribute('tabindex')),
    false,
    'no tab stop is moved by a tabindex',
  )
})
