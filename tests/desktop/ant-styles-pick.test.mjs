// Every Swarm draws style A (Remaster), stable across list order and polls,
// style A when no Swarm is open, shared across every Swarm surface, Lead stays queen.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'
import { pathToFileURL } from 'node:url'

import {
  PLUGIN_PATH, React, act, button, cleanup, click, fakeGateway, member, memberRow, mount, openPane, run, setup,
} from './harness.mjs'

afterEach(cleanup)
const plugin = await import(pathToFileURL(PLUGIN_PATH).href)
const { Ant } = plugin

const SW1_TO_7 = ['sw1', 'sw2', 'sw3', 'sw4', 'sw5', 'sw6', 'sw7']
const EXPECTED_ROWS = SW1_TO_7.map((id) => [id, 'A'])
const SWARM_IDS = [
  ...SW1_TO_7, 'sw_000000000001', 'sw_000000000002', 'sw_000000000003',
  'sw_000000000004', 'sw_000000000005', 'sw_000000000006',
  'sw_000000000007', null, undefined,
]
const POSES = ['working', 'resting', 'retired', 'still']
const SIZES = ['board', 'members', 'hub', 'chip', 'colony', 'colonyLarge']

function rowStyles(pane) {
  return SW1_TO_7.map((id) => {
    const ant = pane.querySelector(`[data-swarm-row="${id}"] [data-ant]`)
    assert.equal(ant !== null, true, `row ${id}: ant mark rendered`)
    return [id, ant.getAttribute('data-ant-style')]
  })
}

function assertSurfaceStyle(root, expected, surface) {
  const ants = [...root.querySelectorAll('[data-ant]')]
  assert.equal(ants.length > 0, true, `${surface}: renders at least one ant`)
  assert.deepEqual(ants.map((el) => el.getAttribute('data-ant-style')), ants.map(() => expected), surface)
}

test('per-Swarm antStyle selection is removed and Ant renders style A for all 14 fixture ids plus null/undefined', async () => {
  assert.equal('antStyle' in plugin, false, 'antStyle is removed')
  const box = await mount(
    React.createElement(
      'div',
      null,
      ...SWARM_IDS.map((id, idx) => React.createElement(Ant, { key: String(idx), name: 'impl-1', swarm: id })),
    ),
  )
  const spans = [...box.querySelectorAll('[data-ant]')]
  assert.equal(spans.length, SWARM_IDS.length)
  SWARM_IDS.forEach((id, i) => assert.equal(spans[i].getAttribute('data-ant-style'), 'A', String(id)))
})

test('Swarm list keeps style A on every row across two orders and a poll, with 14px queen marks', async () => {
  const orders = [['initial', SW1_TO_7], ['reversed', [...SW1_TO_7].reverse()]]
  for (const [label, list] of orders) {
    const env = await setup({ swarms: list.map((id) => ({ id, title: `Swarm ${id}`, members: [member('impl-1')] })) })
    try {
      const pane = await openPane(env)
      for (const id of ['sw1', 'sw2']) {
        const mark = pane.querySelector(`[data-swarm-row="${id}"] [data-ant]`)
        assert.equal(mark !== null, true, `${label} ${id}: queen mark exists`)
        assert.deepEqual(
          [mark.getAttribute('data-ant'), mark.getAttribute('data-ant-style'), mark.style.width, mark.style.height],
          ['queen', 'A', '14px', '14px'],
          `${label} ${id}: 14x14 queen mark`,
        )
      }
      assert.deepEqual(rowStyles(pane), EXPECTED_ROWS, `${label} order`)
      if (label === 'initial') {
        env.backend.addPost('sw1', { text: 'poll update' })
        await env.tick()
        assert.deepEqual(rowStyles(pane), EXPECTED_ROWS, 'after a later poll')
      }
    } finally { await cleanup(); env.unload() }
  }
})

test('tab lead without an open Swarm and standalone Ant default to style A', async () => {
  const env = await setup()
  try {
    const row = env.contribution('palette').data
    await mount(React.createElement(row.icon))
    await act(async () => { row.run() })
    const lead = await mount(env.fake.lastWorkspace().options.tabLead())
    const ant = lead.querySelector('[data-ant]')
    assert.equal(ant !== null, true, 'tab lead renders an ant')
    assert.deepEqual([ant.getAttribute('data-ant'), ant.getAttribute('data-ant-style')], ['queen', 'A'])
    const bare = await mount(React.createElement(Ant, { name: 'impl-1' }))
    assert.equal(bare.querySelector('[data-ant]')?.getAttribute('data-ant-style'), 'A')
  } finally { await cleanup(); env.unload() }
})

test('every ant on Overview, Board, Members, transcript header, and Colony shares the Swarm style', async () => {
  const gw = fakeGateway().child('sa-1', {
    rows: [{ role: 'assistant', text: 'checking sprites', timestamp: 1_800_000_010, row_kind: 'message' }],
  })
  const env = await setup({
    gateway: gw,
    swarms: [{
      id: 'sw1', title: 'Style consistency',
      plan: {
        goal: { title: 'Keep one style per Swarm' },
        threads: [{ title: 'Sprites', tasks: [{ title: 'Draw styles', owner: 'rev-1' }, { title: 'Wire views', owner: 'api-1' }] }],
      },
      members: [
        member('coordinator', { role: 'coordinator', status: 'working' }),
        member('rev-1', { status: 'working', subagent_id: 'sa-1', child_session_id: 'child-1' }),
        member('api-1', { status: 'working', subagent_id: 'sa-2', child_session_id: 'child-2' }),
        member('impl-8', { status: 'queued', run_state: 'planned' }),
      ],
      runs: [run('rev-1', { subagent_id: 'sa-1' }), run('api-1', { subagent_id: 'sa-2' })],
      posts: [
        { author: 'coordinator', text: 'start @rev-1 @api-1' },
        { author: 'rev-1', text: 'sprites ready' },
        { author: 'api-1', text: 'views checked' },
      ],
    }],
  })
  try {
    const pane = await openPane(env)
    await click(pane.querySelector('[data-swarm-row="sw1"]'))
    await env.tick()
    assertSurfaceStyle(pane, 'A', 'Overview')
    await click(button(pane, 'Board'))
    assertSurfaceStyle(pane, 'A', 'Board')
    await click(button(pane, 'Members'))
    assertSurfaceStyle(pane, 'A', 'Members')
    await click(button(memberRow(pane, 'rev-1'), 'Transcript'))
    const panel = pane.querySelector('[data-transcript="rev-1"]')
    assert.equal(panel !== null, true, 'transcript panel opened')
    assertSurfaceStyle(panel, 'A', 'Transcript header')
    await click(button(pane, 'Graph'))
    const map = pane.querySelector('[data-colony-map]')
    assert.equal(map !== null, true, 'Colony map rendered')
    assertSurfaceStyle(map, 'A', 'Colony')
  } finally { await cleanup(); env.unload() }
})

test('Lead stays data-ant="queen" in style A across sw1-sw7 and across every pose and size', async () => {
  const swarms = SW1_TO_7.map((id) => ({
    id, title: `Swarm ${id}`, members: [member('coordinator', { role: 'coordinator', status: 'working' }), member('impl-1')],
  }))
  const env = await setup({ swarms })
  try {
    const pane = await openPane(env)
    for (const id of SW1_TO_7) {
      await click(pane.querySelector(`[data-swarm-row="${id}"]`))
      await env.tick()
      await click(button(pane, 'Members'))
      const lead = memberRow(pane, 'coordinator')?.querySelector('[data-ant]')
      assert.equal(lead !== null, true, `${id}: Lead ant on Members`)
      assert.deepEqual([lead.getAttribute('data-ant'), lead.getAttribute('data-ant-style')], ['queen', 'A'], id)
      await click(button(pane, 'Swarms'))
    }
  } finally { await cleanup(); env.unload() }
  const cases = SW1_TO_7.flatMap((id) => POSES.flatMap((pose) => SIZES.map((size) => [id, pose, size])))
  const box = await mount(React.createElement('div', null, ...cases.map(([id, pose, size]) =>
    React.createElement(Ant, { key: `${id}-${pose}-${size}`, name: 'coordinator', pose, size, swarm: id }))))
  const spans = [...box.querySelectorAll('[data-ant]')]
  assert.equal(spans.length, cases.length)
  cases.forEach(([id, pose, size], i) => {
    assert.deepEqual([spans[i].getAttribute('data-ant'), spans[i].getAttribute('data-ant-style')], ['queen', 'A'], `${id} ${pose} ${size}`)
  })
})
