// Swarm Board opens on the list from one command palette row, with no composer button.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { afterEach, test } from 'node:test'
import { pathToFileURL } from 'node:url'

import {
  PLUGIN_PATH, React, absent, act, cleanup, click, fakeBackend, hasButton, loadFakeSdk, makeCtx,
  member, mount, setup, textOf, unmount,
} from './harness.mjs'

afterEach(cleanup)
const h = React.createElement

// Copy of `setupShell` (contributions.test.mjs): plugin copy whose `usePortalShell` returns true|false.
const FAKE_SDK = new URL('./fake-sdk.mjs', import.meta.url).href
registerHooks({
  resolve(specifier, context, nextResolve) {
    const portal = /[?&]portal=(true|false)$/.exec(context.parentURL ?? '')?.[1]
    if (specifier !== '@hermes/plugin-sdk' || !portal) return nextResolve(specifier, context)
    const source = `export * from ${JSON.stringify(FAKE_SDK)}; export const usePortalShell = () => ${portal}`
    return { url: `data:text/javascript,${encodeURIComponent(source)}`, shortCircuit: true }
  },
})

async function setupShell(portal, options = {}) {
  const { fake } = await loadFakeSdk()
  fake.reset()
  const backend = fakeBackend(options)
  const plugin = (await import(`${pathToFileURL(PLUGIN_PATH).href}?portal=${portal}`)).default
  const fakeCtx = makeCtx(backend)
  plugin.register(fakeCtx.ctx)
  return { plugin, backend, fake, ...fakeCtx }
}

async function runRow(env, { mountIcon = true } = {}) {
  const row = env.contribution('palette').data
  if (mountIcon) await mount(h(row.icon))
  await act(async () => { row.run() })
}

test('registers one palette row matching CHOICE 2 and no composer.actions area', async () => {
  const env = await setup()
  const palette = env.contributions.filter((c) => c.area === 'palette')
  assert.equal(palette.length, 1)
  assert.equal(env.contributions.some((c) => c.area === 'composer.actions'), false)
  const [contrib] = palette
  const row = contrib.data
  assert.deepEqual(
    [contrib.id, row.id, row.label, row.keywords, typeof row.icon, typeof row.run],
    ['palette', 'swarm-board', 'Swarm Board', ['swarms', 'lead', 'members', 'membros'], 'function', 'function'],
  )
  assert.deepEqual(Object.keys(row).sort(), ['icon', 'id', 'keywords', 'label', 'run'])
  for (const key of ['action', 'detail', 'detailVariant', 'keepOpen', 'order']) {
    assert.equal(key in contrib, false, `contribution omits ${key}`)
    assert.equal(key in row, false, `row data omits ${key}`)
  }
})

test('palette row label stays Swarm Board in pt-BR and pt-br host locale', async () => {
  const env = await setup({ language: 'pt-BR' })
  await act(async () => { env.fake.locale = 'pt-br' })
  await env.tick()
  assert.equal(env.contribution('palette').data.label, 'Swarm Board')
})

test('palette row opens the list with no Swarm, with an urgent Swarm, and after select and onClose', async () => {
  const empty = await setup()
  await runRow(empty)
  assert.equal(empty.fake.workspaces.length, 1)
  const ws = empty.fake.lastWorkspace()
  assert.deepEqual(
    [ws.id, ws.options.surface, 'dock' in ws.options, ws.options.minWidth, ws.options.title, typeof ws.options.tabLead],
    ['swarm-board', 'tool-panel', false, '360px', 'Swarm', 'function'],
  )
  const emptyPane = await mount(ws.options.render())
  await empty.tick()
  assert.equal(hasButton(emptyPane, 'Draft a Swarm in chat') && absent(emptyPane, '[data-swarm-title]'), true)
  await cleanup(); empty.unload()

  const stall = { stalled: true, reason: 'stopped_with_handoff', next_actor: 'coordinator', needs_you: true, idle_seconds: 900, threshold_seconds: 600, last_activity_at: 1 }
  const env = await setup({
    swarms: [{ id: 'sw1', title: 'Urgent ship', members: [member('impl-1', { status: 'needs_attention', run_state: 'stopped' })], stall }],
  })
  await env.tick()
  await runRow(env)
  const pane = await mount(env.fake.lastWorkspace().options.render())
  await env.tick()
  assert.equal(absent(pane, '[data-swarm-row="sw1"] [data-needs-you]'), false, 'active urgent Swarm on list')
  assert.equal(absent(pane, '[data-swarm-title]'), true, 'did not jump into detail')

  await click(pane.querySelector('[data-swarm-row="sw1"]'))
  await env.tick()
  assert.equal(textOf(pane.querySelector('[data-swarm-title]')), 'Urgent ship')
  await unmount(pane)
  await act(async () => { env.fake.lastWorkspace().options.onClose?.() })

  await runRow(env)
  const reopened = await mount(env.fake.lastWorkspace().options.render())
  await env.tick()
  assert.equal(absent(reopened, '[data-swarm-row="sw1"] [data-needs-you]'), false, 'reopens on list after onClose')
  assert.equal(absent(reopened, '[data-swarm-title]'), true)
})

test('shells: redesign uses tool-panel without dock, Classic docks right, and unmounted icon skips dock', async () => {
  const portal = await setupShell(true)
  await runRow(portal)
  const portalOpts = portal.fake.lastWorkspace().options
  assert.equal(portalOpts.surface, 'tool-panel')
  assert.equal('dock' in portalOpts, false)
  await cleanup(); portal.unload()

  const classic = await setupShell(false)
  await runRow(classic)
  assert.deepEqual(classic.fake.lastWorkspace().options.dock, { pane: 'workspace', pos: 'right' })
  await cleanup(); classic.unload()

  const cold = await setupShell(false)
  await runRow(cold, { mountIcon: false })
  assert.equal('dock' in cold.fake.lastWorkspace().options, false)
})

test('palette icon is the still queen hidden from assistive technology and starts no interval', async () => {
  const env = await setup()
  const row = env.contribution('palette').data
  const before = env.liveIntervals().length
  const box = await mount(h(row.icon, { className: 'palette-icon' }))
  const ant = box.querySelector('[data-ant]')
  assert.equal(ant !== null, true, 'renders queen ant')
  assert.deepEqual(
    [ant.getAttribute('data-ant'), ant.getAttribute('data-ant-pose'), ant.getAttribute('aria-hidden')],
    ['queen', 'still', 'true'],
  )
  const style = getComputedStyle(ant)
  assert.deepEqual([style.width, style.height], ['14px', '14px'])
  assert.equal(env.liveIntervals().length, before, 'starts no interval')
})

test('on a host without openWorkspace the palette row opens nothing and throws nothing', async () => {
  const env = await setup()
  const { host } = await import('@hermes/plugin-sdk')
  const openWorkspace = host.openWorkspace
  host.openWorkspace = undefined
  try {
    const row = env.contribution('palette').data
    await mount(h(row.icon))
    await assert.doesNotReject(async () => { await act(async () => { row.run() }) })
    assert.equal(env.fake.workspaces.length, 0)
  } finally { host.openWorkspace = openWorkspace }
})

test('desktop/plugin.js drops composer-button symbols, styles, and composer.* catalog keys', async () => {
  const source = readFileSync(PLUGIN_PATH, 'utf8')
  for (const token of ['ComposerButton', 'PaneIcon', 'Codicon', 'composerButton', 'attentionMarkRing', 'COMPOSER_AREAS', "'composer."]) {
    assert.equal(source.includes(token), false, `unexpected ${token} in desktop/plugin.js`)
  }
  const { MESSAGES } = await import(pathToFileURL(PLUGIN_PATH).href)
  for (const lang of Object.keys(MESSAGES)) {
    assert.deepEqual(Object.keys(MESSAGES[lang]).filter((k) => k.startsWith('composer.')), [], `${lang} composer.*`)
  }
})
