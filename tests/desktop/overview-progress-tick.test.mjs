// ProgressRing renders a tinted success disc with a tick SVG at 100% done,
// and done task rows in the Overview carry the same tinted success disc behind their tick glyph.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import { absent, button, cleanup, click, member, openPane, setup, textOf } from './harness.mjs'

afterEach(cleanup)

const ATTENTION = 'var(--portal-status-attention, var(--ui-status-warning))'
const CONTROL_STROKE = 'var(--portal-stroke-control, var(--ui-stroke-primary))'

async function openOverview(swarm = {}, options = {}) {
  const env = await setup({
    ...options,
    swarms: [{ id: 'sw1', title: 'Release checklist', ...swarm }],
  })
  const pane = await openPane(env)
  await click(button(pane, /Release checklist/))
  await env.tick()
  return { env, pane }
}

function sixTasksPlan(ownerA, ownerB) {
  return {
    goal: 'Complete release checks',
    threads: [
      {
        title: 'Core checks',
        tasks: [
          { title: 'Check build', owner: ownerA },
          { title: 'Check lint', owner: ownerA },
          { title: 'Check types', owner: ownerA },
        ],
      },
      {
        title: 'Verification',
        tasks: [
          { title: 'Check migrations', owner: ownerA },
          { title: 'Check docs', owner: ownerA },
          { title: 'Final review', owner: ownerB },
        ],
      },
    ],
  }
}

function sixDoneSwarm(overrides = {}) {
  return {
    plan: sixTasksPlan('worker-a', 'worker-b'),
    members: [
      member('coordinator', { role: 'coordinator', status: 'working', run_state: 'running' }),
      member('worker-a', {
        status: 'done',
        run_state: 'stopped',
        last_post_seq: 1,
        last_post_preview: 'Five checks complete',
      }),
      member('worker-b', {
        status: 'done',
        run_state: 'stopped',
        last_post_seq: 2,
        last_post_preview: 'Final review complete',
      }),
    ],
    posts: [
      { author: 'worker-a', text: 'Five checks complete' },
      { author: 'worker-b', text: 'Final review complete' },
    ],
    ...overrides,
  }
}

function allStatusesSwarm() {
  return {
    plan: {
      goal: 'Exercise every task state',
      threads: [
        {
          title: 'Release track',
          tasks: [
            { title: 'Task done', owner: 'm-done' },
            { title: 'Task review', owner: 'm-rev' },
            { title: 'Task working', owner: 'm-work' },
            { title: 'Task attention', owner: 'm-attn' },
            { title: 'Task idle', owner: 'm-idle' },
            { title: 'Task queued', owner: 'm-wait' },
          ],
        },
      ],
    },
    members: [
      member('coordinator', { role: 'coordinator', status: 'working', run_state: 'running' }),
      member('m-done', { status: 'done', run_state: 'stopped', last_post_seq: 1, last_post_preview: 'Done' }),
      member('m-rev', {
        status: 'review',
        run_state: 'stopped',
        rule: 'review_requested',
        last_post_seq: 2,
        last_post_preview: 'Ready for review',
      }),
      member('m-work', { status: 'working', run_state: 'running', last_post_seq: 3, last_post_preview: 'Running' }),
      member('m-attn', {
        status: 'needs_attention',
        run_state: 'stopped',
        rule: 'ended_with_unread',
        last_post_seq: 4,
        last_post_preview: 'Needs answer',
      }),
      member('m-idle', { status: 'idle', run_state: 'stopped', rule: 'run_ended', last_post_seq: 5, last_post_preview: 'Paused' }),
      member('m-wait', { status: 'queued', run_state: 'planned', rule: 'awaiting_start' }),
    ],
    posts: [
      { author: 'm-done', text: 'Done' },
      { author: 'm-rev', text: 'Ready for review' },
      { author: 'm-work', text: 'Running' },
      { author: 'm-attn', text: 'Needs answer' },
      { author: 'm-idle', text: 'Paused' },
    ],
  }
}

function assertRingTotals(ring, totals, label) {
  assert.equal(ring.getAttribute('width'), '18', `${label}: width is 18`)
  assert.equal(ring.getAttribute('height'), '18', `${label}: height is 18`)
  assert.equal(ring.getAttribute('viewBox'), '0 0 18 18', `${label}: viewBox is 0 0 18 18`)
  assert.equal(ring.getAttribute('aria-hidden'), 'true', `${label}: aria-hidden is true`)
  assert.equal(ring.getAttribute('data-ring-done'), String(totals.done), `${label}: data-ring-done`)
  assert.equal(ring.getAttribute('data-ring-review'), String(totals.review), `${label}: data-ring-review`)
  assert.equal(ring.getAttribute('data-ring-working'), String(totals.working), `${label}: data-ring-working`)
  assert.equal(ring.getAttribute('data-ring-total'), String(totals.total), `${label}: data-ring-total`)
}

function assertCompleteTick(pane, totals, label) {
  const ring = pane.querySelector('[data-progress-ring][data-progress-complete]')
  assert.equal(ring !== null, true, `${label}: [data-progress-ring][data-progress-complete] exists`)
  assert.equal(ring.tagName.toLowerCase(), 'svg', `${label}: rendered as SVG`)
  assertRingTotals(ring, totals, label)
  assert.equal(ring.textContent, '', `${label}: SVG tick adds no textContent`)
  assert.equal(ring.getAttribute('aria-label'), null, `${label}: SVG tick has no aria-label`)
  assert.equal(absent(ring, 'title'), true, `${label}: SVG tick has no <title>`)

  const circles = [...ring.querySelectorAll('circle')]
  assert.equal(circles.length, 1, `${label}: exactly 1 circle (tinted disc only, no track or arcs)`)
  assert.equal(
    circles.every((c) => !c.hasAttribute('stroke-dasharray')),
    true,
    `${label}: no circle carries stroke-dasharray`,
  )
  assert.equal(
    circles.some((c) => c.getAttribute('stroke') === CONTROL_STROKE),
    false,
    `${label}: no track circle is drawn`,
  )
  const [disc] = circles
  assert.equal(disc.getAttribute('fill'), 'var(--ui-success)', `${label}: disc fill uses var(--ui-success)`)
  assert.equal(disc.getAttribute('fill-opacity'), '0.22', `${label}: disc fill-opacity is 0.22`)
  const discStroke = disc.getAttribute('stroke')
  assert.equal(discStroke === null || discStroke === 'none', true, `${label}: disc has no stroke`)

  const paths = [...ring.querySelectorAll('path')]
  assert.equal(paths.length, 1, `${label}: exactly one tick path is drawn`)
  const [tick] = paths
  assert.equal(tick.getAttribute('fill'), 'none', `${label}: tick path fill is none`)
  assert.equal(tick.getAttribute('stroke'), 'var(--ui-success)', `${label}: tick path stroke is var(--ui-success)`)
  assert.equal(tick.getAttribute('stroke-linecap'), 'round', `${label}: tick path stroke-linecap is round`)
  assert.equal(tick.getAttribute('stroke-linejoin'), 'round', `${label}: tick path stroke-linejoin is round`)
  assert.equal((tick.getAttribute('d') ?? '').trim().length > 0, true, `${label}: tick path has geometry`)
}

function assertIncompleteRing(pane, totals, expectedArcs, label) {
  const ring = pane.querySelector('[data-progress-ring]')
  assert.equal(ring !== null, true, `${label}: [data-progress-ring] exists`)
  assert.equal(absent(pane, '[data-progress-ring][data-progress-complete]'), true, `${label}: no data-progress-complete`)
  assertRingTotals(ring, totals, label)
  assert.equal(ring.querySelectorAll('path').length, 0, `${label}: no tick path`)

  const circles = [...ring.querySelectorAll('circle')]
  const trackCircles = circles.filter((c) => !c.hasAttribute('stroke-dasharray'))
  assert.equal(trackCircles.length, 1, `${label}: exactly one track circle`)
  assert.equal(trackCircles[0].getAttribute('fill'), 'none', `${label}: track fill is none`)
  assert.equal(trackCircles[0].getAttribute('stroke'), CONTROL_STROKE, `${label}: track stroke is control stroke`)

  const arcCircles = circles.filter((c) => c.hasAttribute('stroke-dasharray'))
  assert.equal(arcCircles.length, Object.keys(expectedArcs).length, `${label}: expected arc count`)
  const actualArcs = Object.fromEntries(
    arcCircles.map((c) => [
      c.getAttribute('stroke'),
      {
        fill: c.getAttribute('fill'),
        len: Number(String(c.getAttribute('stroke-dasharray')).split(' ')[0]).toFixed(3),
        offset: Number(c.getAttribute('stroke-dashoffset') || 0).toFixed(3),
      },
    ]),
  )
  assert.deepEqual(actualArcs, expectedArcs, `${label}: arc strokes, lengths, and offsets`)
}

async function ensureExpanded(scope, label) {
  const toggle = scope.querySelector('button[aria-expanded]')
  assert.equal(toggle !== null, true, `${label}: disclosure toggle exists`)
  if (toggle.getAttribute('aria-expanded') !== 'true') await click(toggle)
  assert.equal(toggle.getAttribute('aria-expanded'), 'true', `${label}: disclosure is expanded`)
  return toggle
}

function readTaskGlyph(scope, title) {
  const titleEl = [...scope.querySelectorAll('span[title]')].find((el) => el.getAttribute('title') === title)
  assert.equal(titleEl !== undefined, true, `task title "${title}" is rendered`)
  const row = titleEl.parentElement?.parentElement ?? null
  assert.equal(row !== null, true, `task row for "${title}" exists`)
  const svg = row.querySelector('svg[viewBox="0 0 14 14"]')
  assert.equal(svg !== null, true, `14x14 TaskGlyph SVG for "${title}" exists`)
  const circle = svg.querySelector('circle')
  const path = svg.querySelector('path')
  return {
    width: svg.getAttribute('width'),
    height: svg.getAttribute('height'),
    viewBox: svg.getAttribute('viewBox'),
    ariaHidden: svg.getAttribute('aria-hidden'),
    circleCount: svg.querySelectorAll('circle').length,
    circleFill: circle?.getAttribute('fill') ?? null,
    circleFillOpacity: circle?.getAttribute('fill-opacity') ?? null,
    circleStroke: circle?.getAttribute('stroke') ?? null,
    circleDash: circle?.getAttribute('stroke-dasharray') ?? null,
    pathCount: svg.querySelectorAll('path').length,
    pathFill: path?.getAttribute('fill') ?? null,
    pathStroke: path?.getAttribute('stroke') ?? null,
    pathD: path?.getAttribute('d') ?? null,
  }
}

function assertDoneRowGlyph(scope, title, label) {
  const glyph = readTaskGlyph(scope, title)
  assert.equal(glyph.width, '14', `${label}: 14px width`)
  assert.equal(glyph.height, '14', `${label}: 14px height`)
  assert.equal(glyph.viewBox, '0 0 14 14', `${label}: 14x14 viewBox`)
  assert.equal(glyph.ariaHidden, 'true', `${label}: aria-hidden`)
  assert.equal(glyph.circleCount, 1, `${label}: one circle`)
  assert.equal(glyph.circleFill, 'var(--ui-success)', `${label}: circle fill is var(--ui-success)`)
  assert.equal(glyph.circleFillOpacity, '0.22', `${label}: circle fill-opacity is 0.22`)
  assert.equal(glyph.circleStroke, 'var(--ui-success)', `${label}: circle stroke is var(--ui-success)`)
  assert.equal(glyph.circleDash, null, `${label}: circle has no dasharray`)
  assert.equal(glyph.pathCount, 1, `${label}: one tick path`)
  assert.equal(glyph.pathFill, 'none', `${label}: tick path fill is none`)
  assert.equal(glyph.pathStroke, 'var(--ui-success)', `${label}: tick path stroke is var(--ui-success)`)
  assert.equal((glyph.pathD ?? '').trim().length > 0, true, `${label}: tick path has geometry`)
}

const EXPECTED_NON_DONE_GLYPHS = {
  working: {
    width: '14',
    height: '14',
    viewBox: '0 0 14 14',
    ariaHidden: 'true',
    circleCount: 1,
    circleFill: 'none',
    circleFillOpacity: null,
    circleStroke: 'var(--ui-accent)',
    circleDash: '24 9',
    pathCount: 0,
    pathFill: null,
    pathStroke: null,
    pathD: null,
  },
  review: {
    width: '14',
    height: '14',
    viewBox: '0 0 14 14',
    ariaHidden: 'true',
    circleCount: 1,
    circleFill: 'none',
    circleFillOpacity: null,
    circleStroke: ATTENTION,
    circleDash: null,
    pathCount: 0,
    pathFill: null,
    pathStroke: null,
    pathD: null,
  },
  needs_attention: {
    width: '14',
    height: '14',
    viewBox: '0 0 14 14',
    ariaHidden: 'true',
    circleCount: 1,
    circleFill: 'none',
    circleFillOpacity: null,
    circleStroke: ATTENTION,
    circleDash: null,
    pathCount: 1,
    pathFill: 'none',
    pathStroke: ATTENTION,
    pathD: 'M7 4v3.4M7 9.6v.4',
  },
  idle: {
    width: '14',
    height: '14',
    viewBox: '0 0 14 14',
    ariaHidden: 'true',
    circleCount: 1,
    circleFill: 'none',
    circleFillOpacity: null,
    circleStroke: 'var(--ui-text-secondary)',
    circleDash: null,
    pathCount: 1,
    pathFill: 'none',
    pathStroke: 'var(--ui-text-secondary)',
    pathD: 'M5.5 5v4M8.5 5v4',
  },
  queued: {
    width: '14',
    height: '14',
    viewBox: '0 0 14 14',
    ariaHidden: 'true',
    circleCount: 1,
    circleFill: 'none',
    circleFillOpacity: null,
    circleStroke: 'var(--ui-text-secondary)',
    circleDash: '2 2',
    pathCount: 0,
    pathFill: null,
    pathStroke: null,
    pathD: null,
  },
}

// -- 1. 6 of 6 renders the tinted disc and tick --------------------------------------------------

test('6 of 6 renders a tinted success disc and tick SVG with data-progress-complete and no arcs or track', async () => {
  const { pane } = await openOverview(sixDoneSwarm())
  assertCompleteTick(pane, { done: 6, review: 0, working: 0, total: 6 }, '6 of 6')
})

// -- 2. 5 of 6 across all non-done states keeps the ring -----------------------------------------

test('5 of 6 with the sixth task in review, working, needs_attention, idle, or queued keeps the ring', async () => {
  const fivePct = ((5 / 6) * 100).toFixed(3)
  const onePct = ((1 / 6) * 100).toFixed(3)
  const negFivePct = (-((5 / 6) * 100)).toFixed(3)
  const zero = (0).toFixed(3)

  const cases = [
    {
      status: 'review',
      memberOpts: { status: 'review', run_state: 'stopped', rule: 'review_requested', last_post_seq: 2, last_post_preview: 'In review' },
      totals: { done: 5, review: 1, working: 0, total: 6 },
      arcs: {
        'var(--ui-success)': { fill: 'none', len: fivePct, offset: zero },
        [ATTENTION]: { fill: 'none', len: onePct, offset: negFivePct },
      },
    },
    {
      status: 'working',
      memberOpts: { status: 'working', run_state: 'running', last_post_seq: 2, last_post_preview: 'Running check' },
      totals: { done: 5, review: 0, working: 1, total: 6 },
      arcs: {
        'var(--ui-success)': { fill: 'none', len: fivePct, offset: zero },
        'var(--ui-accent)': { fill: 'none', len: onePct, offset: negFivePct },
      },
    },
    {
      status: 'needs_attention',
      memberOpts: {
        status: 'needs_attention',
        run_state: 'stopped',
        rule: 'ended_with_unread',
        last_post_seq: 2,
        last_post_preview: 'Blocked on question',
      },
      totals: { done: 5, review: 0, working: 0, total: 6 },
      arcs: {
        'var(--ui-success)': { fill: 'none', len: fivePct, offset: zero },
      },
    },
    {
      status: 'idle',
      memberOpts: { status: 'idle', run_state: 'stopped', rule: 'run_ended', last_post_seq: 2, last_post_preview: 'Stopped early' },
      totals: { done: 5, review: 0, working: 0, total: 6 },
      arcs: {
        'var(--ui-success)': { fill: 'none', len: fivePct, offset: zero },
      },
    },
    {
      status: 'queued',
      memberOpts: { status: 'queued', run_state: 'planned', rule: 'awaiting_start' },
      totals: { done: 5, review: 0, working: 0, total: 6 },
      arcs: {
        'var(--ui-success)': { fill: 'none', len: fivePct, offset: zero },
      },
    },
  ]

  for (const c of cases) {
    const { pane } = await openOverview({
      plan: sixTasksPlan('worker-a', 'worker-b'),
      members: [
        member('coordinator', { role: 'coordinator', status: 'working', run_state: 'running' }),
        member('worker-a', {
          status: 'done',
          run_state: 'stopped',
          last_post_seq: 1,
          last_post_preview: 'Five checks complete',
        }),
        member('worker-b', c.memberOpts),
      ],
      posts: [
        { author: 'worker-a', text: 'Five checks complete' },
        ...(c.memberOpts.last_post_seq ? [{ author: 'worker-b', text: c.memberOpts.last_post_preview }] : []),
      ],
    })
    assertIncompleteRing(pane, c.totals, c.arcs, `5 of 6 (${c.status})`)
    await cleanup()
  }
})

// -- 3. 0 of 0 renders one track circle without tick ---------------------------------------------

test('0 of 0 renders one track circle without data-progress-complete or a tick path', async () => {
  // planModel synthesizes a task for every non-Lead worker in the roster, so total === 0 occurs on
  // a Lead-only empty plan; state: 'closed' keeps ProgressCard visible rather than showing the start guide.
  const { pane } = await openOverview({
    state: 'closed',
    plan: { goal: 'No tasks recorded' },
    members: [member('coordinator', { role: 'coordinator', status: 'idle', run_state: 'stopped' })],
  })
  assertIncompleteRing(pane, { done: 0, review: 0, working: 0, total: 0 }, {}, '0 of 0 (closed)')
})

// -- 4. Filtered totals decide -------------------------------------------------------------------

test('filtered totals decide between ring and tick across All, done worker, review worker, and back to All', async () => {
  const { pane } = await openOverview({
    plan: {
      goal: 'Ship release checklist',
      threads: [
        {
          title: 'Backend',
          tasks: [
            { title: 'Schema check', owner: 'impl-done' },
            { title: 'Migration review', owner: 'impl-review' },
          ],
        },
        {
          title: 'Frontend',
          tasks: [
            { title: 'Styles check', owner: 'impl-done' },
            { title: 'State wiring', owner: 'impl-work' },
          ],
        },
      ],
    },
    members: [
      member('coordinator', { role: 'coordinator', status: 'working', run_state: 'running' }),
      member('impl-done', { status: 'done', run_state: 'stopped', last_post_seq: 1, last_post_preview: 'Both checks passed' }),
      member('impl-review', {
        status: 'review',
        run_state: 'stopped',
        rule: 'review_requested',
        last_post_seq: 2,
        last_post_preview: 'Ready for review',
      }),
      member('impl-work', { status: 'working', run_state: 'running', last_post_seq: 3, last_post_preview: 'Wiring view' }),
    ],
    posts: [
      { author: 'impl-done', text: 'Both checks passed' },
      { author: 'impl-review', text: 'Ready for review' },
      { author: 'impl-work', text: 'Wiring view' },
    ],
  })

  const mixedTotals = { done: 2, review: 1, working: 1, total: 4 }
  const mixedArcs = {
    'var(--ui-success)': { fill: 'none', len: (50).toFixed(3), offset: (0).toFixed(3) },
    [ATTENTION]: { fill: 'none', len: (25).toFixed(3), offset: (-50).toFixed(3) },
    'var(--ui-accent)': { fill: 'none', len: (25).toFixed(3), offset: (-75).toFixed(3) },
  }

  assert.equal(pane.querySelector('[data-team-tile="all"]').getAttribute('aria-pressed'), 'true')
  assertIncompleteRing(pane, mixedTotals, mixedArcs, 'All (initial)')

  await click(pane.querySelector('[data-team-tile="impl-done"]'))
  assert.equal(pane.querySelector('[data-team-tile="impl-done"]').getAttribute('aria-pressed'), 'true')
  assertCompleteTick(pane, { done: 2, review: 0, working: 0, total: 2 }, 'filtered to all-done worker')

  await click(pane.querySelector('[data-team-tile="impl-review"]'))
  assert.equal(pane.querySelector('[data-team-tile="impl-review"]').getAttribute('aria-pressed'), 'true')
  assertIncompleteRing(
    pane,
    { done: 0, review: 1, working: 0, total: 1 },
    { [ATTENTION]: { fill: 'none', len: (100).toFixed(3), offset: (0).toFixed(3) } },
    'filtered to review worker',
  )

  await click(pane.querySelector('[data-team-tile="all"]'))
  assert.equal(pane.querySelector('[data-team-tile="all"]').getAttribute('aria-pressed'), 'true')
  assertIncompleteRing(pane, mixedTotals, mixedArcs, 'All (restored)')
})

// -- 5. Live update transitions ring -> tick -> ring ---------------------------------------------

test('live update turns the ring into the tick when the last review task becomes done and restores the ring on revert', async () => {
  const lead = member('coordinator', { role: 'coordinator', status: 'working', run_state: 'running' })
  const workerA = member('worker-a', {
    status: 'done',
    run_state: 'stopped',
    last_post_seq: 1,
    last_post_preview: 'Five checks complete',
  })
  const workerBReview = member('worker-b', {
    status: 'review',
    run_state: 'stopped',
    rule: 'review_requested',
    last_post_seq: 2,
    last_post_preview: 'Ready for review',
  })
  const workerBDone = member('worker-b', {
    status: 'done',
    run_state: 'stopped',
    last_post_seq: 2,
    last_post_preview: 'Review accepted',
  })

  const { env, pane } = await openOverview({
    plan: sixTasksPlan('worker-a', 'worker-b'),
    members: [lead, workerA, workerBReview],
    posts: [
      { author: 'worker-a', text: 'Five checks complete' },
      { author: 'worker-b', text: 'Ready for review' },
    ],
  })

  const reviewArcs = {
    'var(--ui-success)': { fill: 'none', len: ((5 / 6) * 100).toFixed(3), offset: (0).toFixed(3) },
    [ATTENTION]: { fill: 'none', len: ((1 / 6) * 100).toFixed(3), offset: (-((5 / 6) * 100)).toFixed(3) },
  }
  assertIncompleteRing(pane, { done: 5, review: 1, working: 0, total: 6 }, reviewArcs, 'before update (5/6)')

  env.backend.setMembers('sw1', [lead, workerA, workerBDone])
  await env.tick()
  assertCompleteTick(pane, { done: 6, review: 0, working: 0, total: 6 }, 'after review -> done (6/6)')

  env.backend.setMembers('sw1', [lead, workerA, workerBReview])
  await env.tick()
  assertIncompleteRing(pane, { done: 5, review: 1, working: 0, total: 6 }, reviewArcs, 'after done -> review (5/6)')
})

// -- 6. Progress button label unchanged in en and pt-BR ------------------------------------------

test('at 6 of 6 the Progress button text stays unchanged in English and pt-BR and the ring SVG stays decorative', async () => {
  for (const [language, expectedText] of [
    ['en', '6 of 6 tasks done'],
    ['pt-BR', '6 de 6 tarefas concluídas'],
  ]) {
    const { pane } = await openOverview(sixDoneSwarm(), { language })
    const btn = pane.querySelector('[data-overview-section="progress"] button[aria-expanded]')
    assert.equal(btn !== null, true, `${language}: Progress button exists`)
    assert.equal(textOf(btn), expectedText, `${language}: Progress button text is unchanged`)

    const ring = btn.querySelector('[data-progress-ring]')
    assert.equal(ring !== null, true, `${language}: ring SVG exists inside Progress button`)
    assert.equal(ring.textContent, '', `${language}: ring SVG adds no textContent`)
    assert.equal(ring.getAttribute('aria-hidden'), 'true', `${language}: ring SVG carries aria-hidden="true"`)
    assert.equal(ring.getAttribute('aria-label'), null, `${language}: ring SVG has no aria-label`)
    assert.equal(absent(ring, 'title'), true, `${language}: ring SVG has no <title>`)
    await cleanup()
  }
})

// -- 7. The tick ignores Swarm state -------------------------------------------------------------

test('the tick ignores Swarm state: active Swarm with working Lead keeps Live header and working Lead status', async () => {
  const { pane } = await openOverview(sixDoneSwarm({ state: 'active' }))
  assertCompleteTick(pane, { done: 6, review: 0, working: 0, total: 6 }, 'active Swarm at 6/6')

  const liveEl = pane.querySelector('[data-live-state]')
  assert.equal(liveEl !== null, true, 'header live indicator exists')
  assert.equal(liveEl.getAttribute('data-live-state'), 'live', 'header stays live')
  assert.equal(textOf(liveEl), 'Live', 'header text stays Live')

  const leadStatus = pane.querySelector('[data-team-lead] [data-status]')
  assert.equal(leadStatus !== null, true, 'Lead status badge exists in Team')
  assert.equal(leadStatus.getAttribute('data-status'), 'working', 'Lead data-status stays working')
  assert.equal(textOf(leadStatus), 'Coordinator', 'the Lead card says only the role')

  await cleanup()

  const { pane: closedPane } = await openOverview(
    sixDoneSwarm({
      state: 'closed',
      members: [
        member('coordinator', { role: 'coordinator', status: 'idle', run_state: 'stopped' }),
        member('worker-a', {
          status: 'done',
          run_state: 'stopped',
          last_post_seq: 1,
          last_post_preview: 'Five checks complete',
        }),
        member('worker-b', {
          status: 'done',
          run_state: 'stopped',
          last_post_seq: 2,
          last_post_preview: 'Final review complete',
        }),
      ],
    }),
  )
  assertCompleteTick(closedPane, { done: 6, review: 0, working: 0, total: 6 }, 'closed Swarm at 6/6')
  const closedLiveEl = closedPane.querySelector('[data-live-state]')
  assert.equal(closedLiveEl?.getAttribute('data-live-state'), 'closed', 'closed header state stays closed')
  assert.equal(textOf(closedLiveEl), 'Closed', 'closed header text stays Closed')
})

// -- 8. Done task rows (O4) carry the tinted success disc ----------------------------------------

test('done task rows in both the expanded Progress list and an opened thread card render the tinted success disc behind the tick', async () => {
  const { pane } = await openOverview(allStatusesSwarm())

  const progress = pane.querySelector('[data-overview-section="progress"]')
  assert.equal(progress !== null, true, 'Progress section exists')
  await ensureExpanded(progress, 'Progress card')
  assertDoneRowGlyph(progress, 'Task done', 'expanded Progress list done row')

  const threadCard = pane.querySelector('[data-thread-card="thread-0"]')
  assert.equal(threadCard !== null, true, 'thread card exists')
  await ensureExpanded(threadCard, 'Thread card')
  assertDoneRowGlyph(threadCard, 'Task done', 'opened thread card done row')
})

// -- 9. Non-done task rows (O4) keep fill="none" and today's primitives --------------------------

test('non-done task rows (review, working, needs_attention, idle, queued) keep fill="none", no fill-opacity, and today\'s primitives', async () => {
  const { pane } = await openOverview(allStatusesSwarm())

  const running = pane.querySelector('[data-overview-section="running"]')
  assert.equal(running !== null, true, 'Running section exists')
  assert.deepEqual(readTaskGlyph(running, 'Task working'), EXPECTED_NON_DONE_GLYPHS.working, 'Running card working row')
  assert.deepEqual(readTaskGlyph(running, 'Task review'), EXPECTED_NON_DONE_GLYPHS.review, 'Running card review row')

  const progress = pane.querySelector('[data-overview-section="progress"]')
  assert.equal(progress !== null, true, 'Progress section exists')
  await ensureExpanded(progress, 'Progress card')
  assert.deepEqual(readTaskGlyph(progress, 'Task attention'), EXPECTED_NON_DONE_GLYPHS.needs_attention, 'Progress list attention row')
  assert.deepEqual(readTaskGlyph(progress, 'Task idle'), EXPECTED_NON_DONE_GLYPHS.idle, 'Progress list idle row')
  assert.deepEqual(readTaskGlyph(progress, 'Task queued'), EXPECTED_NON_DONE_GLYPHS.queued, 'Progress list queued row')

  const threadCard = pane.querySelector('[data-thread-card="thread-0"]')
  assert.equal(threadCard !== null, true, 'thread card exists')
  await ensureExpanded(threadCard, 'Thread card')
  assert.deepEqual(readTaskGlyph(threadCard, 'Task working'), EXPECTED_NON_DONE_GLYPHS.working, 'Thread card working row')
  assert.deepEqual(readTaskGlyph(threadCard, 'Task review'), EXPECTED_NON_DONE_GLYPHS.review, 'Thread card review row')
  assert.deepEqual(readTaskGlyph(threadCard, 'Task attention'), EXPECTED_NON_DONE_GLYPHS.needs_attention, 'Thread card attention row')
  assert.deepEqual(readTaskGlyph(threadCard, 'Task idle'), EXPECTED_NON_DONE_GLYPHS.idle, 'Thread card idle row')
  assert.deepEqual(readTaskGlyph(threadCard, 'Task queued'), EXPECTED_NON_DONE_GLYPHS.queued, 'Thread card queued row')
})
