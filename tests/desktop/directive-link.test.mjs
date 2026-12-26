import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { afterEach, test } from 'node:test'
import { pathToFileURL } from 'node:url'

import { PLUGIN_PATH, cleanup, click, fakeBackend, loadFakeSdk, makeCtx, member, mount, setup, textOf } from './harness.mjs'

afterEach(cleanup)

const SWARMS = [{ id: 'sw1', title: 'Ship the parser', members: [member('impl-1')] }]

// A plugin copy imported with `?portal=true|false` gets the fake SDK plus a `usePortalShell` hook
// answering the redesign (true) or Classic (false), as in contributions.test.mjs.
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

/** The directive for `id`, rendered through the public contribution once the Swarm list has loaded. */
async function renderDirective(env, id) {
  await env.tick()
  const container = await mount(env.contribution('transcript.directives').data.render({ attrs: { id }, sessionId: 's1', streaming: false }))
  await env.tick()
  return container
}

test('the directive renders one native button, Open the Swarm UI, with no box, title line or id', async () => {
  const env = await setup({ swarms: SWARMS })
  const container = await renderDirective(env, 'sw1')
  assert.equal(container.children.length, 1)
  const link = container.firstElementChild
  assert.equal(link.tagName, 'BUTTON')
  assert.equal(link.getAttribute('type'), 'button')
  const style = getComputedStyle(link)
  assert.equal(style.textDecoration, 'underline')
  assert.equal(style.borderStyle, 'none')
  assert.equal(style.backgroundColor, 'rgba(0, 0, 0, 0)')
  assert.equal(style.backgroundImage, 'none')
  assert.equal(container.querySelectorAll('button').length, 1)
  assert.equal(textOf(link), '🐜 Open the Swarm UI')
  assert.equal(textOf(container), '🐜 Open the Swarm UI')
  const mark = link.firstElementChild
  assert.equal(mark.getAttribute('aria-hidden'), 'true')
  assert.equal(textOf(mark), '🐜')
  assert.equal(link.children.length, 1)
  for (const el of container.querySelectorAll('*')) {
    assert.doesNotMatch(el.textContent, /Swarm Board|Ship the parser|sw1/)
  }
})

test('activating the link opens the pane on its Swarm in both shells, with the same dock as before', async () => {
  for (const portal of [false, true]) {
    const env = await setupShell(portal, { swarms: SWARMS })
    const container = await renderDirective(env, 'sw1')
    await click(container.querySelector('button'))
    const workspace = env.fake.lastWorkspace()
    assert.equal(workspace.id, 'swarm-board')
    if (portal) {
      assert.equal(workspace.options.surface, 'tool-panel')
      assert.equal('dock' in workspace.options, false)
    } else {
      assert.deepEqual(workspace.options.dock, { pane: 'workspace', pos: 'right' })
    }
    const pane = await mount(workspace.options.render())
    await env.tick()
    assert.match(textOf(pane), /Ship the parser/)
    assert.ok(env.paths().some((p) => p.startsWith('/swarms/sw1')), env.paths().join(', '))
    await cleanup()
  }
})

test("the link's title is the Swarm's title when the list holds it, and absent when it does not", async () => {
  const env = await setup({ swarms: SWARMS })
  const known = await renderDirective(env, 'sw1')
  assert.equal(known.querySelector('button').getAttribute('title'), 'Ship the parser')
  const unknown = await renderDirective(env, 'nope')
  assert.equal(unknown.querySelector('button').hasAttribute('title'), false)
  assert.equal(textOf(unknown), '🐜 Open the Swarm UI')
})

// Two Swarms share a title (one of them closed); a third has its own.
const TWINS = [
  { id: 'sw1', title: 'Ship the parser', members: [member('impl-1')] },
  { id: 'sw2', title: 'Ship the parser', state: 'closed', members: [member('impl-1')] },
  { id: 'sw3', title: 'Fix the lexer', members: [member('impl-1')] },
]

test("when two listed Swarms share a title, each link's title is the title and its own id", async () => {
  const env = await setup({ swarms: TWINS })
  for (const id of ['sw1', 'sw2']) {
    const container = await renderDirective(env, id)
    assert.equal(container.querySelector('button').getAttribute('title'), `Ship the parser (${id})`)
  }
})

test('a Swarm whose title no other listed Swarm has keeps the bare title', async () => {
  const env = await setup({ swarms: TWINS })
  const container = await renderDirective(env, 'sw3')
  assert.equal(container.querySelector('button').getAttribute('title'), 'Fix the lexer')
})

test('a same-title link keeps its text, accessible name and emoji, and opens its own Swarm', async () => {
  const env = await setup({ swarms: TWINS })
  const container = await renderDirective(env, 'sw2')
  const link = container.querySelector('button')
  assert.equal(textOf(link), '🐜 Open the Swarm UI')
  assert.equal(link.hasAttribute('aria-label'), false)
  const named = [...link.childNodes].filter((n) => n.getAttribute?.('aria-hidden') !== 'true')
  assert.equal(named.map((n) => n.textContent).join('').trim(), 'Open the Swarm UI')
  assert.equal(link.firstElementChild.getAttribute('aria-hidden'), 'true')
  assert.equal(textOf(link.firstElementChild), '🐜')
  await click(link)
  const pane = await mount(env.fake.lastWorkspace().options.render())
  await env.tick()
  assert.ok(env.paths().some((p) => p.startsWith('/swarms/sw2')), env.paths().join(', '))
  assert.equal(env.paths().some((p) => p.startsWith('/swarms/sw1')), false, env.paths().join(', '))
  assert.match(textOf(pane), /Ship the parser/)
})

test('three Swarms with one title all show their id; a title differing in case or spaces does not count', async () => {
  const swarms = [
    ...['sw1', 'sw2', 'sw3'].map((id) => ({ id, title: 'Ship the parser', members: [member('impl-1')] })),
    { id: 'sw4', title: 'ship the parser', members: [member('impl-1')] },
    { id: 'sw5', title: 'Ship the parser ', members: [member('impl-1')] },
  ]
  const env = await setup({ swarms })
  const titles = []
  for (const { id } of swarms) titles.push((await renderDirective(env, id)).querySelector('button').getAttribute('title'))
  assert.deepEqual(titles, [
    'Ship the parser (sw1)',
    'Ship the parser (sw2)',
    'Ship the parser (sw3)',
    'ship the parser',
    'Ship the parser ',
  ])
})

test('two Swarms with an empty title keep the empty title, with no id', async () => {
  const swarms = ['sw1', 'sw2'].map((id) => ({ id, title: '', members: [member('impl-1')] }))
  const env = await setup({ swarms })
  for (const id of ['sw1', 'sw2']) {
    const container = await renderDirective(env, id)
    assert.equal(container.querySelector('button').getAttribute('title'), '')
  }
})

test('an empty or missing id renders nothing', async () => {
  const env = await setup({ swarms: SWARMS })
  const directive = env.contribution('transcript.directives').data
  for (const attrs of [{}, { id: '' }, { id: '   ' }]) {
    assert.equal(directive.render({ attrs, sessionId: 's1', streaming: false }), null, JSON.stringify(attrs))
  }
})

test('in Portuguese the link reads Abrir a UI do Swarm', async () => {
  const env = await setup({ language: 'pt-BR', swarms: SWARMS })
  const container = await renderDirective(env, 'sw1')
  assert.equal(container.querySelectorAll('button').length, 1)
  assert.equal(textOf(container), '🐜 Abrir a UI do Swarm')
})
