import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { afterEach, test } from 'node:test'
import { pathToFileURL } from 'node:url'

import {
  PLUGIN_PATH,
  React,
  absent,
  act,
  button,
  cleanup,
  click,
  fakeBackend,
  loadFakeSdk,
  makeCtx,
  member,
  mount,
  setup,
  textOf,
} from './harness.mjs'

afterEach(cleanup)

const active = (id, members, extra = {}) => ({ id, title: `Swarm ${id}`, members, ...extra })

// The plain fake SDK has no `usePortalShell` (an older host). A plugin copy imported with
// `?portal=true|false` gets the fake SDK plus that hook, answering the redesign (true) or Classic (false).
const FAKE_SDK = new URL('./fake-sdk.mjs', import.meta.url).href
registerHooks({
  resolve(specifier, context, nextResolve) {
    const portal = /[?&]portal=(true|false)$/.exec(context.parentURL ?? '')?.[1]
    if (specifier !== '@hermes/plugin-sdk' || !portal) return nextResolve(specifier, context)
    const source = `export * from ${JSON.stringify(FAKE_SDK)}; export const usePortalShell = () => ${portal}`
    return { url: `data:text/javascript,${encodeURIComponent(source)}`, shortCircuit: true }
  },
})

/** `setup`, with the plugin running on a host whose `usePortalShell` answers `portal`. */
async function setupShell(portal, options = {}) {
  const { fake } = await loadFakeSdk()
  fake.reset()
  const backend = fakeBackend(options)
  const plugin = (await import(`${pathToFileURL(PLUGIN_PATH).href}?portal=${portal}`)).default
  const fakeCtx = makeCtx(backend)
  plugin.register(fakeCtx.ctx)
  return { plugin, backend, fake, ...fakeCtx }
}

/** Mount the palette row's icon (as the host does) and run the row. */
async function runPaletteRow(env) {
  const row = env.contribution('palette').data
  await mount(React.createElement(row.icon))
  await act(async () => {
    row.run()
  })
}

/** What the palette row asked `host.openWorkspace` for. */
async function openedOptions(env) {
  await runPaletteRow(env)
  return env.fake.lastWorkspace().options
}

test('Classic (the host says no redesign) keeps the tile docked right of the workspace', async () => {
  const options = await openedOptions(await setupShell(false))
  assert.deepEqual(options.dock, { pane: 'workspace', pos: 'right' })
  assert.equal(options.minWidth, '360px')
})

test('the redesigned shell gets a tool-panel tab and no dock', async () => {
  const options = await openedOptions(await setupShell(true))
  assert.equal(options.surface, 'tool-panel')
  assert.equal(typeof options.tabLead, 'function')
  assert.equal('dock' in options, false)
  assert.equal(options.minWidth, '360px')
})

test('the status chip and the directive card open the Classic tile too', async () => {
  const env = await setupShell(false, { swarms: [active('sw1', [member('impl-1')])] })
  await env.tick()
  const chip = await mount(env.contribution('statusBar.right').render())
  await click(chip.querySelector('button'))
  assert.deepEqual(env.fake.lastWorkspace().options.dock, { pane: 'workspace', pos: 'right' })
  const card = await mount(env.contribution('transcript.directives').data.render({ attrs: { id: 'sw1' } }))
  await click(button(card, '🐜 Open the Swarm UI'))
  assert.equal(env.fake.workspaces.length, 2)
  assert.deepEqual(env.fake.lastWorkspace().options.dock, { pane: 'workspace', pos: 'right' })
})

test('registers the command palette row, the status-bar chip and the swarm-board directive', async () => {
  const env = await setup()
  const areas = env.contributions.map((c) => c.area).sort()
  assert.deepEqual(areas, ['palette', 'statusBar.right', 'transcript.directives'])
  assert.equal(env.contribution('transcript.directives').data.name, 'swarm-board')
})

// sdk/open-workspace.ts: an explicit `dock` wins over the tool panel, and Classic ignores `surface`
// (it then opens the host's default workspace tab), so the one call asks for the tool panel and no dock.
test('the palette row opens the pane as a tool-panel tab with a leading icon and no dock', async () => {
  const env = await setup()
  await runPaletteRow(env)
  const workspace = env.fake.lastWorkspace()
  assert.equal(workspace.id, 'swarm-board')
  assert.equal(workspace.options.surface, 'tool-panel')
  assert.equal('dock' in workspace.options, false)
  assert.equal(workspace.options.minWidth, '360px')
  assert.equal(workspace.options.title, 'Swarm')
  assert.equal(typeof workspace.options.render, 'function')
  assert.equal(typeof workspace.options.tabLead, 'function')
  const lead = await mount(workspace.options.tabLead())
  assert.equal(lead.firstElementChild?.getAttribute('aria-hidden'), 'true', 'a decorative icon')
  assert.equal(textOf(lead), '')
})

// The tool-panel tab's leading icon is the mini queen, drawn by the host outside the pane's
// provider.
test('the tab lead is the still mini queen on its 14px chip, hidden from assistive technology', async () => {
  const { ANT_GRIDS } = await import(pathToFileURL(PLUGIN_PATH).href)
  const env = await setup()
  await runPaletteRow(env)
  const timers = env.liveIntervals().length
  const lead = await mount(env.fake.lastWorkspace().options.tabLead())
  const ant = lead.querySelector('[data-ant]')
  const svg = ant?.querySelector('svg')
  assert.deepEqual(
    [ant?.getAttribute('data-ant'), ant?.getAttribute('data-ant-pose'), ant?.getAttribute('aria-hidden')],
    ['queen', 'still', 'true'],
  )
  assert.equal(lead.firstElementChild === ant, true, 'the ant tile is the whole lead')
  assert.deepEqual([ant.style.width, ant.style.height], ['14px', '14px'])
  assert.deepEqual([svg.getAttribute('viewBox'), svg.getAttribute('width'), svg.getAttribute('height')], ['0 0 12 10', '12', '10'])
  const cells = [...svg.querySelectorAll('[data-cells]')].map((path) => path.getAttribute('data-cells')).sort()
  assert.deepEqual(cells, [...new Set(ANT_GRIDS.mini.queen.join('').replace(/\./g, ''))].sort(), 'the mini queen grid')
  assert.equal(lead.querySelectorAll('i.codicon').length, 0, 'not the host icon')
  assert.equal(textOf(lead), '')
  assert.equal(env.liveIntervals().length, timers, 'a still queen starts no ticker')
})

test('the palette row does nothing harmful when the host has no openWorkspace', async () => {
  const env = await setup()
  const { host } = await import('@hermes/plugin-sdk')
  const openWorkspace = host.openWorkspace
  host.openWorkspace = undefined
  try {
    await runPaletteRow(env)
    assert.equal(env.fake.workspaces.length, 0)
  } finally {
    host.openWorkspace = openWorkspace
  }
})

test('the status-bar chip is hidden while no Swarm is active', async () => {
  const env = await setup({ swarms: [active('sw1', [member('impl-1')], { state: 'closed' })] })
  await env.tick()
  const chip = await mount(env.contribution('statusBar.right').render())
  assert.ok(absent(chip, 'button'))
  assert.equal(textOf(chip), '')
})

test('the status-bar chip shows the running count of active Swarms and opens the pane', async () => {
  const env = await setup({
    swarms: [active('sw1', [member('impl-1'), member('impl-2'), member('verifier', { run_state: 'stopped', status: 'queued' })])],
  })
  await env.tick()
  const chip = await mount(env.contribution('statusBar.right').render())
  assert.equal(textOf(chip.querySelector('button')), 'Swarm: 2 running')
  await click(chip.querySelector('button'))
  assert.equal(env.fake.lastWorkspace().id, 'swarm-board')
})

/** The status chip of a host whose `usePortalShell` answers `portal` (or the plain fake: no hook). */
async function chipOn(portal) {
  const options = { swarms: [active('sw1', [member('impl-1')])] }
  const env = portal === undefined ? await setup(options) : await setupShell(portal, options)
  await env.tick()
  return (await mount(env.contribution('statusBar.right').render())).querySelector('button')
}

// The redesigned bar styles every chip through `[data-slot='portal-status-bar-chip'] > *`
// (portal-status-bar.css): an inline look would beat that rule, so the chip has none there.
test('in the redesigned shell the status chip carries no look of its own: no class, no inline style', async () => {
  const item = await chipOn(true)
  assert.equal(textOf(item), 'Swarm: 1 running')
  assert.equal(item.getAttribute('class'), null)
  assert.equal(item.getAttribute('style'), null)
})

// Classic draws plugin chips as they are: the plugin's own style, host theme variables only,
// secondary ink (tertiary is under 4.5:1 for this small text), and no host class list.
for (const [shell, portal] of [
  ['Classic', false],
  ['a host that cannot say its shell', undefined],
]) {
  test(`on ${shell} the status chip has its own style with secondary ink and no host class`, async () => {
    const item = await chipOn(portal)
    assert.equal(item.getAttribute('class'), null)
    assert.equal(item.style.color, 'var(--ui-text-secondary)')
    assert.equal(item.style.fontSize, '0.6875rem')
    assert.equal(item.style.height, '100%')
  })
}

test('the status-bar chip says "Needs attention" when a Swarm is stalled or needs attention', async () => {
  const env = await setup({ swarms: [active('sw1', [member('impl-1')])] })
  await env.tick()
  const chip = await mount(env.contribution('statusBar.right').render())
  assert.equal(textOf(chip.querySelector('button')), 'Swarm: 1 running')

  env.backend.setStall('sw1', { stalled: true, reason: 'no activity' })
  await env.tick()
  assert.equal(chip.querySelector('button').getAttribute('aria-label'), 'Needs attention. Swarm sw1: The work has stopped')

  env.backend.setStall('sw1', { stalled: false, reason: null })
  env.backend.setMembers('sw1', [member('impl-1', { run_state: 'stopped', status: 'needs_attention' })])
  await env.tick()
  assert.equal(chip.querySelector('button').getAttribute('aria-label'), 'Needs attention. Swarm sw1: 1 Member needs a next step')
  assert.equal(textOf(chip.querySelector('button')), 'Needs attention', 'the reason is never beside the label')
})

test('the ::swarm-board directive renders a card that opens the pane on that Swarm', async () => {
  const env = await setup({ swarms: [active('sw1', [member('impl-1')], { title: 'Ship the parser' })] })
  const directive = env.contribution('transcript.directives').data
  const card = await mount(directive.render({ attrs: { id: 'sw1' }, sessionId: 's1', streaming: false }))
  assert.equal(textOf(card), '🐜 Open the Swarm UI')
  await click(button(card, '🐜 Open the Swarm UI'))
  const workspace = env.fake.lastWorkspace()
  assert.equal(workspace.id, 'swarm-board')
  const pane = await mount(workspace.options.render())
  await env.tick()
  assert.match(textOf(pane), /Ship the parser/)
  assert.ok(env.paths().some((p) => p.startsWith('/swarms/sw1')), env.paths().join(', '))
})

test('the ::swarm-board directive renders nothing without an id', async () => {
  const env = await setup()
  const directive = env.contribution('transcript.directives').data
  assert.ok(directive.render({ attrs: {}, sessionId: 's1', streaming: false }) === null)
})
