// In style A across distinct Swarms (sw1-sw7), killed Members render dimmed and
// grayscale, resting Members draw z in var(--ui-text-secondary), and one 250 ms ticker steps
// walking ants unless reduced motion is set.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import { button, cleanup, click, member, memberRow, openPane, setup } from './harness.mjs'

afterEach(cleanup)

const SWARMS = ['sw1', 'sw2', 'sw3', 'sw4', 'sw5', 'sw6', 'sw7']

const roster = [
  member('coordinator', { role: 'coordinator', status: 'working' }),
  member('impl-1', { status: 'working' }),
  member('impl-2', { status: 'queued', run_state: 'planned' }),
  member('old-1', { status: 'done', run_state: 'killed' }),
]

const antOf = (pane, name) => memberRow(pane, name)?.querySelector('[data-ant]') ?? null
const attr = (pane, name, key) => antOf(pane, name)?.getAttribute(key) ?? null
const walkers = (env) => env.liveIntervals().filter((timer) => timer.ms === 250).length

async function openSwarmMembers(id) {
  const env = await setup({ swarms: [{ id, title: `Swarm ${id}`, members: roster }] })
  const pane = await openPane(env)
  await click(button(pane, new RegExp(`Swarm ${id}`)))
  await env.tick()
  await click(button(pane, 'Members'))
  return { env, pane }
}

test('across sw1-sw7 in style A, a killed Member is dimmed and grayscale and a resting Member draws z in secondary ink', async () => {
  for (const id of SWARMS) {
    const { env, pane } = await openSwarmMembers(id)
    try {
      const toggle = pane.querySelector('[data-member-group="retired"] button[aria-expanded]')
      assert.equal(toggle !== null, true, `${id}: Retired group toggle`)
      await click(toggle)

      for (const name of roster.map((m) => m.name)) {
        assert.equal(attr(pane, name, 'data-ant-style'), 'A', `${id} ${name}: style A`)
      }

      assert.equal(attr(pane, 'old-1', 'data-ant-pose'), 'retired', `${id}: retired pose`)
      assert.equal(attr(pane, 'old-1', 'data-ant-frame'), 'idle', `${id}: retired frame`)
      const killedSvg = antOf(pane, 'old-1')?.querySelector('svg')
      assert.equal(killedSvg !== null, true, `${id}: killed Member svg`)
      assert.equal(killedSvg.style.opacity, '0.5', `${id}: killed opacity 0.5`)
      assert.match(killedSvg.style.filter, /^grayscale\(/, `${id}: killed grayscale filter`)
      assert.equal(antOf(pane, 'old-1')?.querySelector('[data-ant-done-mark]') === null, true, `${id}: retired gets no done mark`)

      assert.equal(attr(pane, 'impl-2', 'data-ant-pose'), 'resting', `${id}: resting pose`)
      assert.equal(attr(pane, 'impl-2', 'data-ant-frame'), 'rest', `${id}: resting frame`)
      const z = antOf(pane, 'impl-2')?.querySelector('path[data-cells="z"]')
      assert.equal(z !== null, true, `${id}: resting z path`)
      assert.equal(z.style.fill, 'var(--ui-text-secondary)', `${id}: z uses var(--ui-text-secondary)`)
      assert.equal(antOf(pane, 'impl-2')?.querySelector('[data-ant-done-mark]') === null, true, `${id}: planned gets no done mark`)
    } finally {
      await cleanup()
      env.unload()
    }
  }
})

test('across sw1-sw7 in style A, one 250 ms ticker steps walk1 and walk2 for walking ants', async () => {
  for (const id of SWARMS) {
    const { env, pane } = await openSwarmMembers(id)
    try {
      assert.equal(walkers(env), 1, `${id}: one 250 ms ticker`)
      assert.equal(attr(pane, 'coordinator', 'data-ant-style'), 'A', `${id}: Lead style`)
      assert.equal(attr(pane, 'impl-1', 'data-ant-style'), 'A', `${id}: worker style`)

      const first = attr(pane, 'impl-1', 'data-ant-frame')
      assert.match(first, /^walk[12]$/, `${id}: initial walk frame`)
      const second = first === 'walk1' ? 'walk2' : 'walk1'
      assert.equal(attr(pane, 'coordinator', 'data-ant-frame'), first, `${id}: Lead shares frame`)

      await env.tick()
      assert.deepEqual(
        [attr(pane, 'coordinator', 'data-ant-frame'), attr(pane, 'impl-1', 'data-ant-frame')],
        [second, second],
        `${id}: stepped to ${second}`,
      )
      await env.tick()
      assert.equal(attr(pane, 'impl-1', 'data-ant-frame'), first, `${id}: stepped back to ${first}`)
      assert.equal(attr(pane, 'impl-2', 'data-ant-frame'), 'rest', `${id}: resting ant holds rest`)
    } finally {
      await cleanup()
      env.unload()
    }
  }
})

test('across sw1-sw7 in style A, reduced motion starts no 250 ms ticker and holds walk1', async () => {
  const saved = window.matchMedia
  window.matchMedia = (query) => ({ matches: query === '(prefers-reduced-motion: reduce)', media: query })
  try {
    for (const id of SWARMS) {
      const { env, pane } = await openSwarmMembers(id)
      try {
        assert.equal(walkers(env), 0, `${id}: zero 250 ms tickers`)
        assert.equal(attr(pane, 'impl-1', 'data-ant-style'), 'A', `${id}: style attr`)
        assert.equal(attr(pane, 'impl-1', 'data-ant-frame'), 'walk1', `${id}: initial frame walk1`)
        await env.tick()
        assert.deepEqual(
          [attr(pane, 'coordinator', 'data-ant-frame'), attr(pane, 'impl-1', 'data-ant-frame')],
          ['walk1', 'walk1'],
          `${id}: holds walk1 after tick`,
        )
      } finally {
        await cleanup()
        env.unload()
      }
    }
  } finally {
    window.matchMedia = saved
  }
})

function hasAngledTickPath(svg) {
  if (!svg) return false
  return [...svg.querySelectorAll('path')].some((p) => {
    const nums = (p.getAttribute('d') ?? '').match(/-?\d+(?:\.\d+)?/g)?.map(Number) ?? []
    if (nums.length < 6) return false
    const [x0, y0, x1, y1, x2, y2] = nums
    return x1 > x0 && y1 > y0 && x2 > x1 && y2 < y1
  })
}

test('across sw1-sw7 in style A, done uses still plus a success tick mark with no z or ticker, while closed non-done stays still without a tick', async () => {
  const doneRoster = [
    member('coordinator', { role: 'coordinator', status: 'idle', run_state: 'running', rule: 'swarm_closed' }),
    member('done-1', { status: 'done', run_state: 'stopped', rule: 'latest_post_done' }),
    member('plan-1', { status: 'queued', run_state: 'planned', rule: 'awaiting_start' }),
    member('park-1', { status: 'idle', run_state: 'stopped', rule: 'run_ended' }),
    member('old-1', { status: 'done', run_state: 'killed', rule: 'member_killed', killed_at: 1_800_000_010 }),
  ]

  for (const id of SWARMS) {
    const env = await setup({ swarms: [{ id, title: `Swarm ${id}`, state: 'closed', members: doneRoster }] })
    try {
      const pane = await openPane(env)
      await click(button(pane, new RegExp(`Swarm ${id}`)))
      await env.tick()
      await click(button(pane, 'Members'))
      const toggle = pane.querySelector('[data-member-group="retired"] button[aria-expanded]')
      assert.equal(toggle !== null, true, `${id}: Retired group toggle`)
      await click(toggle)

      assert.equal(walkers(env), 0, `${id}: no 250 ms ticker without walking ants`)

      // Done worker: still pose, idle frame, no sleep marks, actual success tick SVG.
      assert.equal(attr(pane, 'done-1', 'data-ant-style'), 'A', `${id}: done style A`)
      assert.equal(attr(pane, 'done-1', 'data-ant-pose'), 'still', `${id}: done pose still`)
      assert.equal(attr(pane, 'done-1', 'data-ant-frame'), 'idle', `${id}: done frame idle`)
      const doneTile = antOf(pane, 'done-1')
      assert.equal(doneTile?.querySelector('path[data-cells="z"]') === null, true, `${id}: done has no z`)
      assert.equal(doneTile?.querySelector('svg')?.getAttribute('viewBox'), '0 0 44 36', `${id}: sprite svg remains first`)
      const mark = doneTile?.querySelector('svg[data-ant-done-mark]')
      assert.equal(mark !== null, true, `${id}: done completion mark rendered`)
      assert.equal(mark?.getAttribute('aria-hidden'), 'true', `${id}: done mark decorative`)
      assert.equal(mark?.style.pointerEvents, 'none', `${id}: done mark does not steal events`)
      assert.equal(mark?.querySelector('circle[fill="var(--ui-green)"]') !== null, true, `${id}: done mark uses var(--ui-green)`)
      assert.equal(hasAngledTickPath(mark), true, `${id}: done mark draws an angled tick path`)

      // Closed non-done controls (Lead, planned, parked): still/idle, zero z, zero tick mark.
      for (const name of ['coordinator', 'plan-1', 'park-1']) {
        assert.equal(attr(pane, name, 'data-ant-pose'), 'still', `${id} ${name}: closed non-done pose still`)
        assert.equal(attr(pane, name, 'data-ant-frame'), 'idle', `${id} ${name}: closed non-done frame idle`)
        assert.equal(antOf(pane, name)?.querySelector('path[data-cells="z"]') === null, true, `${id} ${name}: closed has no z`)
        assert.equal(antOf(pane, name)?.querySelector('[data-ant-done-mark]') === null, true, `${id} ${name}: closed non-done has no tick`)
      }

      // Retired beats both done and closed: dimmed retired, zero tick mark.
      assert.equal(attr(pane, 'old-1', 'data-ant-pose'), 'retired', `${id}: retired beats done and closed`)
      assert.equal(antOf(pane, 'old-1')?.querySelector('[data-ant-done-mark]') === null, true, `${id}: retired has no tick`)
    } finally {
      await cleanup()
      env.unload()
    }
  }
})
