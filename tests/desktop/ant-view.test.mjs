// The ant on the Members rows: the queen for the Lead, a hue per worker, a pose per state, and one shared
// ticker for the walking ones that runs only through ctx, only on screen and never under reduced motion.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import { cleanup, click, member, memberRow, openMembers, setDocumentHidden } from './harness.mjs'

afterEach(cleanup)

const roster = [
  member('coordinator', { role: 'coordinator', status: 'working' }),
  member('impl-1', { status: 'working' }),
  member('impl-2', { status: 'queued', run_state: 'planned' }),
  member('rev-1', { status: 'done', run_state: 'stopped' }),
  member('old-1', { status: 'done', run_state: 'killed' }),
]

const antOf = (pane, name) => memberRow(pane, name)?.querySelector('[data-ant]') ?? null
const attr = (pane, name, key) => antOf(pane, name)?.getAttribute(key) ?? null
const walkers = (env) => env.liveIntervals().filter((timer) => timer.ms === 250).length

async function expandRetired(pane) {
  const toggle = pane.querySelector('[data-member-group="retired"] button[aria-expanded]')
  assert.equal(toggle !== null, true, 'Retired group toggle')
  assert.equal(toggle.getAttribute('aria-expanded'), 'false', 'Retired starts collapsed')
  await click(toggle)
}

test('every Members row carries its ant: the queen for the Lead, a hue per worker, a pose per state', async () => {
  const { pane } = await openMembers({ swarm: { members: roster } })
  await expandRetired(pane)
  const seen = roster.map(({ name }) => `${name} ${attr(pane, name, 'data-ant')} ${attr(pane, name, 'data-ant-pose')}`)
  assert.deepEqual(seen, [
    'coordinator queen working',
    'impl-1 hue-5 working',
    'impl-2 hue-8 resting',
    'rev-1 hue-0 still',
    'old-1 hue-8 retired',
  ])
  const doneAnt = antOf(pane, 'rev-1')
  assert.equal(doneAnt?.querySelector('svg[data-ant-done-mark]') !== null, true, 'done Member renders completion mark')
  assert.equal(doneAnt?.querySelector('[data-cells="z"]') === null, true, 'done Member has no sleep marks')
  assert.equal(antOf(pane, 'impl-2')?.querySelector('[data-ant-done-mark]') === null, true, 'planned Member has no done mark')
  assert.equal(antOf(pane, 'old-1')?.querySelector('[data-ant-done-mark]') === null, true, 'retired Member has no done mark')
})

test('the Members tile is 50 by 44 and draws the 44 by 36 sprite at 1 CSS px per cell', async () => {
  const { pane } = await openMembers({ swarm: { members: roster } })
  const tile = antOf(pane, 'impl-1')
  const svg = tile.querySelector('svg')
  assert.deepEqual([tile.style.width, tile.style.height], ['50px', '44px'])
  assert.deepEqual([svg.getAttribute('viewBox'), svg.getAttribute('width'), svg.getAttribute('height')], ['0 0 44 36', '44', '36'])
  assert.equal(svg.getAttribute('shape-rendering'), 'crispEdges')
  assert.equal(tile.getAttribute('aria-hidden'), 'true', 'the @name next to it already says who it is')
})

test('frames follow the pose: walking ants step, a resting one sleeps under its z, a retired one is dimmed', async () => {
  const { pane } = await openMembers({ swarm: { members: roster } })
  await expandRetired(pane)
  assert.match(attr(pane, 'impl-1', 'data-ant-frame'), /^walk[12]$/)
  assert.equal(attr(pane, 'impl-2', 'data-ant-frame'), 'rest')
  const z = antOf(pane, 'impl-2').querySelector('[data-cells="z"]')
  assert.equal(z?.style.fill ?? null, 'var(--ui-text-secondary)', 'the z is drawn in a theme ink')
  assert.equal(attr(pane, 'old-1', 'data-ant-frame'), 'idle')
  const retired = antOf(pane, 'old-1').querySelector('svg')
  assert.equal(retired.style.opacity, '0.5')
  assert.match(retired.style.filter, /^grayscale\(/)
  assert.equal(antOf(pane, 'impl-1').querySelector('svg').style.opacity, '', 'a live ant is not dimmed')
})

test('one shared ticker walks every working ant through ctx, about four frames a second', async () => {
  const { env, pane } = await openMembers({ swarm: { members: roster } })
  assert.equal(walkers(env), 1, 'one ticker for two walking ants')
  const first = attr(pane, 'impl-1', 'data-ant-frame')
  assert.match(first, /^walk[12]$/)
  const second = first === 'walk1' ? 'walk2' : 'walk1'
  assert.deepEqual([attr(pane, 'coordinator', 'data-ant-frame'), attr(pane, 'impl-1', 'data-ant-frame')], [first, first])
  await env.tick()
  assert.deepEqual([attr(pane, 'coordinator', 'data-ant-frame'), attr(pane, 'impl-1', 'data-ant-frame')], [second, second])
  await env.tick()
  assert.equal(attr(pane, 'impl-1', 'data-ant-frame'), first)
  assert.equal(attr(pane, 'impl-2', 'data-ant-frame'), 'rest', 'a resting ant does not step')
})

test('the ticker stops while the pane is off screen and after unload', async () => {
  const { env } = await openMembers({ swarm: { members: roster } })
  assert.equal(walkers(env), 1)
  await setDocumentHidden(true)
  assert.equal(walkers(env), 0, 'the window is hidden')
  await setDocumentHidden(false)
  assert.equal(walkers(env), 1)
  env.unload()
  assert.equal(walkers(env), 0)
})

test('no ticker without a walking ant', async () => {
  const { env } = await openMembers({ swarm: { members: [member('impl-2', { status: 'queued' })] } })
  assert.equal(walkers(env), 0)
})

test('under reduced motion no ant animates: walking ants hold their first frame', async () => {
  const saved = window.matchMedia
  window.matchMedia = (query) => ({ matches: query === '(prefers-reduced-motion: reduce)', media: query })
  try {
    const { env, pane } = await openMembers({ swarm: { members: roster } })
    assert.equal(walkers(env), 0)
    await env.tick()
    assert.equal(attr(pane, 'impl-1', 'data-ant-frame'), 'walk1')
  } finally {
    window.matchMedia = saved
  }
})
