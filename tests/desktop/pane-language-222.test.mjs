// The pane and every entry point that shows translated text carry the resolved
// language in `lang`, so assistive technology reads Portuguese text as Portuguese. The English
// fallback of a translated notice keeps its own `lang="en"`. Markup only: no speech is checked.
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { afterEach, test } from 'node:test'
import { pathToFileURL } from 'node:url'

import {
  PLUGIN_PATH, React, act, button, cleanup, click, fakeBackend, loadFakeSdk, makeCtx, member, memberRow, mount, openPane,
  setup, textOf,
} from './harness.mjs'
import { modelsHealth, openRouteMembers } from './members-route.mjs'

afterEach(cleanup)

const SWARMS = [{ id: 'sw1', title: 'Ship the parser', members: [member('impl-1')] }]
const paneRoot = (pane) => pane.querySelector('[data-swarm-board-pane]')
const langOf = (el) => el?.closest('[lang]')?.getAttribute('lang') ?? null

async function withEnv(options, fn) {
  const env = await setup(options)
  try { return await fn(env) } finally { await cleanup(); env.unload() }
}

const CASES = [
  ['explicit pt-BR', { language: 'pt-BR' }, 'pt-BR'],
  ['explicit en on a pt host', { language: 'en', locale: 'pt-br' }, 'en'],
  ['auto with hermes_language pt', { language: 'auto', hermesLanguage: 'pt' }, 'pt-BR'],
  ['auto on an English host', { language: 'auto' }, 'en'],
]

test('the pane root carries the resolved language', async () => {
  for (const [label, { locale, ...options }, expected] of CASES) {
    await withEnv({ ...options, swarms: SWARMS }, async (env) => {
      if (locale) env.fake.locale = locale
      const pane = await openPane(env)
      assert.equal(paneRoot(pane) !== null, true, `${label}: pane root exists`)
      assert.equal(paneRoot(pane).getAttribute('lang'), expected, `${label}: pane root lang`)
      const row = pane.querySelector('[data-swarm-row="sw1"]')
      assert.equal(row !== null, true, `${label}: Swarm row rendered`)
      assert.equal(langOf(row), expected, `${label}: translated row text inherits the pane language`)
    })
  }
})

test('a live host locale switch updates the pane root language', () =>
  withEnv({}, async (env) => {
    const pane = await openPane(env)
    assert.equal(paneRoot(pane).getAttribute('lang'), 'en')
    await act(async () => { env.fake.locale = 'pt-br' })
    assert.equal(paneRoot(pane).getAttribute('lang'), 'pt-BR')
    await act(async () => { env.fake.locale = 'en' })
    assert.equal(paneRoot(pane).getAttribute('lang'), 'en')
  }))

test('the English fallback of a translated notice keeps lang="en" inside a pt-BR pane', async () => {
  const message = "Member models is 'main', but delegation.model pins every subagent to sub-m. Members run on the subagent model."
  const health = modelsHealth('main', { member_models_available: false, member_models_reason: 'main_pinned', member_models_message: message, member_models_values: null })
  const { env, pane } = await openRouteMembers({ language: 'pt-BR', health, swarm: { members: [member('impl-1')] } })
  try {
    assert.equal(paneRoot(pane).getAttribute('lang'), 'pt-BR')
    const fallback = pane.querySelector('[data-models-notice] [lang="en"]')
    assert.equal(fallback !== null, true, 'fallback wrapper exists')
    assert.equal(textOf(fallback), message)
    assert.equal(langOf(fallback.parentElement), 'pt-BR', 'the notice around the fallback is pt-BR')
  } finally { await cleanup(); env.unload() }
})

test('the status chip carries the resolved language', async () => {
  for (const [language, text] of [['pt-BR', 'Swarm: 1 em execução'], ['en', 'Swarm: 1 running']]) {
    await withEnv({ language, swarms: SWARMS }, async (env) => {
      await env.tick()
      const chip = await mount(env.contribution('statusBar.right').render())
      const buttonEl = chip.querySelector('button')
      assert.equal(buttonEl !== null, true, `${language}: chip rendered`)
      assert.equal(textOf(buttonEl), text, `${language}: chip text`)
      assert.equal(buttonEl.getAttribute('lang'), language, `${language}: chip lang`)
    })
  }
})

test('the chat directive link carries the resolved language', async () => {
  for (const [language, text] of [['pt-BR', '🐜 Abrir a UI do Swarm'], ['en', '🐜 Open the Swarm UI']]) {
    await withEnv({ language, swarms: SWARMS }, async (env) => {
      await env.tick()
      const card = await mount(env.contribution('transcript.directives').data.render({ attrs: { id: 'sw1' }, sessionId: 's1', streaming: false }))
      await env.tick()
      const link = card.querySelector('button')
      assert.equal(link !== null, true, `${language}: link rendered`)
      assert.equal(textOf(link), text, `${language}: link text`)
      assert.equal(link.getAttribute('lang'), language, `${language}: link lang`)
    })
  }
})

test('the palette row is static host data: its label and keywords do not follow the pane language', async () => {
  const rows = []
  for (const language of ['en', 'pt-BR']) {
    await withEnv({ language, swarms: SWARMS }, async (env) => {
      await env.tick()
      const { label, keywords, icon } = env.contribution('palette').data
      assert.equal(typeof label, 'string', `${language}: label is a plain string the host renders`)
      rows.push(JSON.stringify({ label, keywords }))
      const iconEl = await mount(React.createElement(icon))
      assert.equal(textOf(iconEl), '', `${language}: the palette icon shows no text that would need a lang`)
    })
  }
  assert.equal(rows[0], rows[1], 'palette label and keywords are the same in en and pt-BR')
  assert.equal(JSON.parse(rows[0]).label, 'Swarm Board')
})

// Tooltip bubbles: the host's Tip portals its label to document.body, outside the pane root and
// its `lang`, so the label itself must carry the pane language.

/** The Members tab of Swarm `Ship` in `language`, with every Tip label the pane shows recorded. */
async function membersWithTips(language, fn) {
  return withEnv({ language, swarms: [{ id: 'sw1', title: 'Ship', members: [member('impl-1')] }] }, async (env) => {
    env.fake.tipLabels = []
    const pane = await openPane(env)
    await click(button(pane, /Ship/))
    await env.tick()
    await click(button(pane, language === 'pt-BR' ? 'Membros' : 'Members'))
    return fn(env, pane)
  })
}

/** The `lang` that applies to the first text of `container`, or null. */
function textLang(container) {
  const walker = document.createTreeWalker(container, 4 /* NodeFilter.SHOW_TEXT */)
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (node.nodeValue.trim()) return langOf(node.parentElement)
  }
  return null
}

test('a tooltip label rendered outside the pane, as the host portal does, carries the pane language', async () => {
  for (const [language, word] of [['pt-BR', /Regra|em execução|ocioso|Execução/i], ['en', /Rule|running|idle|Run/i]]) {
    await membersWithTips(language, async (env, pane) => {
      const tip = memberRow(pane, 'impl-1')?.querySelector('[data-tip]')?.getAttribute('data-tip') ?? ''
      assert.match(tip, word, `${language}: the member row shows a translated tip`)
      assert.equal(env.fake.tipLabels.length > 0, true, `${language}: Tip labels were recorded`)
      for (const label of env.fake.tipLabels) {
        const bubble = await mount(React.createElement('div', { 'data-tip-bubble': '' }, label))
        assert.equal(paneRoot(pane).contains(bubble), false, `${language}: the bubble sits outside the pane`)
        assert.equal(textLang(bubble), language, `${language}: tooltip label "${textOf(bubble)}" lang`)
      }
    })
  }
})

// A host without SDK.Tip: the plugin falls back to a native `title`, which must stay a string.
const NO_TIP_QUERY = '?sdk-without-tip'
// The same fake SDK module (one `fake` handle), with its Tip export shadowed by undefined.
const fakeSdkUrl = new URL('./fake-sdk.mjs', import.meta.url).href
const NO_TIP_SDK = `data:text/javascript,${encodeURIComponent(`export * from '${fakeSdkUrl}'; export const Tip = undefined`)}`
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '@hermes/plugin-sdk' && context.parentURL?.endsWith(NO_TIP_QUERY)) return { url: NO_TIP_SDK, shortCircuit: true }
    return nextResolve(specifier, context)
  },
})

test('without SDK.Tip the tooltip falls back to a plain string title in the pane language', async () => {
  for (const [language, word] of [['pt-BR', /Regra|em execução|ocioso|Execução/i], ['en', /Rule|running|idle|Run/i]]) {
    const { fake } = await loadFakeSdk()
    fake.reset()
    const env = { fake, ...makeCtx(fakeBackend({ language, swarms: [{ id: 'sw1', title: 'Ship', members: [member('impl-1')] }] })) }
    const plugin = (await import(pathToFileURL(PLUGIN_PATH).href + NO_TIP_QUERY)).default
    plugin.register(env.ctx)
    try {
      const pane = await openPane(env)
      await click(button(pane, /Ship/))
      await env.tick()
      await click(button(pane, language === 'pt-BR' ? 'Membros' : 'Members'))
      const row = memberRow(pane, 'impl-1')
      assert.equal(row !== null, true, `${language}: member row rendered`)
      assert.equal(row.querySelector('[data-tip]') === null, true, `${language}: no SDK Tip was used`)
      const titled = row.querySelector('span[title]')
      assert.equal(titled !== null, true, `${language}: the fallback span with a title exists`)
      const title = titled.getAttribute('title')
      assert.equal(typeof title, 'string')
      assert.equal(title.includes('[object'), false, `${language}: the title is the label text, not an element`)
      assert.match(title, word, `${language}: fallback title text`)
      assert.equal(langOf(titled), language, `${language}: the titled trigger inherits the pane language`)
    } finally { await cleanup(); env.unload() }
  }
})
