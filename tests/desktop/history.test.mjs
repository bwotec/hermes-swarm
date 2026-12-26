import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import { absent, act, button, cleanup, click, member, openPane, setup, textOf } from './harness.mjs'

afterEach(cleanup)

const audit = [
  { id: 1, swarm_id: 'sw1', at: 1_800_000_010, actor: 'lead', action: 'swarm_created', detail: { members: 2 } },
  { id: 2, swarm_id: 'sw1', at: 1_800_000_020, actor: 'lead', action: 'plan_revision', detail: { task_count: 2, thread_count: 1 } },
  { id: 3, swarm_id: 'sw1', at: 1_800_000_030, actor: 'impl-1', action: 'checkin', detail: { note: '<script>x</script>' } },
]

async function history() {
  const env = await setup({
    swarms: [{ id: 'sw1', title: 'Ship the parser', members: [member('impl-1')], posts: [{ text: 'hello' }], audit }],
  })
  const pane = await openPane(env)
  await click(button(pane, /Ship the parser/))
  await env.tick()
  env.clearCalls()
  await click(button(pane, 'Raw'))
  await env.tick()
  return { env, pane }
}

test('Raw loads the raw export once and lists audit events newest first', async () => {
  const { env, pane } = await history()
  assert.deepEqual(
    env.paths().filter((p) => p.includes('/raw')),
    ['/swarms/sw1/raw'],
  )
  const rows = [...pane.querySelectorAll('[data-audit-event]')]
  assert.deepEqual(
    rows.map((row) => row.getAttribute('data-audit-event')),
    ['3', '2', '1'],
  )
  assert.match(textOf(rows[0]), /checkin/)
  assert.match(textOf(rows[0]), /impl-1/)
  assert.match(textOf(rows[1]), /task_count/)
})

test('audit details are shown as text, never as HTML', async () => {
  const { pane } = await history()
  assert.match(textOf(pane.querySelector('[data-audit-event="3"]')), /<script>x<\/script>/)
  assert.ok(absent(pane, 'script'))
})

test('the raw JSON view is read-only text of the whole export', async () => {
  const { env, pane } = await history()
  await click(button(pane, 'swarm.json'))
  const views = [...pane.querySelectorAll('[data-raw-json]')]
  assert.deepEqual(views.map((view) => view.tagName), ['PRE', 'PRE', 'PRE'])
  const shown = Object.assign({}, ...views.map((view) => JSON.parse(view.textContent)))
  assert.deepEqual(shown, env.backend.handle('/swarms/sw1/raw'))
  assert.equal(pane.querySelectorAll('textarea, input').length, 0)
})

test('Copy JSON puts the export on the clipboard', async () => {
  const { env, pane } = await history()
  await click(button(pane, 'swarm.json'))
  await click(button(pane, 'Copy JSON (private)'))
  assert.equal(env.fake.clipboard.length, 1)
  assert.deepEqual(JSON.parse(env.fake.clipboard[0]), env.backend.handle('/swarms/sw1/raw'))
  assert.match(textOf(pane), /Copied/)
})

test('Refresh fetches the export again', async () => {
  const { env, pane } = await history()
  env.backend.swarm('sw1').audit.push({ id: 4, swarm_id: 'sw1', at: 1_800_000_040, actor: 'lead', action: 'swarm_closed', detail: {} })
  env.clearCalls()
  await click(button(pane, 'Refresh'))
  assert.deepEqual(env.paths(), ['/swarms/sw1/raw'])
  assert.equal(pane.querySelector('[data-audit-event]').getAttribute('data-audit-event'), '4')
})

test('after the plugin unloads its pane is closed and its buttons do nothing', async () => {
  const { env, pane } = await history()
  const workspace = env.fake.lastWorkspace()
  await act(async () => env.unload())
  assert.equal(workspace.closed, true, 'the workspace was closed on dispose')
  const timers = env.timersCreated()
  env.clearCalls()
  await click(button(pane, 'Refresh'))
  await click(button(pane, 'swarm.json'))
  await click(button(pane, 'Copy JSON (private)'))
  assert.deepEqual(env.paths(), [])
  assert.deepEqual(env.fake.clipboard, [])
  assert.equal(env.timersCreated(), timers, 'no timer after unload')
})

test('a failed export shows an error instead of the views', async () => {
  const env = await setup({ swarms: [{ id: 'sw1', title: 'Ship the parser', members: [member('impl-1')] }] })
  const pane = await openPane(env)
  await click(button(pane, /Ship the parser/))
  await env.tick()
  env.backend.failNext = Object.assign(new Error('503: {"detail":{"code":"db_unavailable","message":"locked"}}'), { status: 503 })
  await click(button(pane, 'Raw'))
  assert.match(textOf(pane), /busy or unavailable/)
  assert.ok(absent(pane, '[data-raw-json]'))
})
