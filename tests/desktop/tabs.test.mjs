// The tab registry: one ordered list says, per tab, its label key, its view, whether the view scrolls
// by itself and whether the tab is shown. Adding a tab is one entry plus its catalog key.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import { PLUGIN_PATH, React, act, button, cleanup, click, member, openPane, setup, textOf } from './harness.mjs'

afterEach(cleanup)

const { MESSAGES, TABS } = await import(new URL(`file://${PLUGIN_PATH}`).href)

async function shipPane(language = 'en') {
  const env = await setup({ language, swarms: [{ id: 'sw1', title: 'Ship', members: [member('impl-1')] }] })
  const pane = await openPane(env)
  await click(button(pane, /Ship/))
  await env.tick()
  return { env, pane }
}

const tabLabels = (pane) => [...pane.querySelectorAll('[role="tab"] [data-tab-label]')].map(textOf)
/** The strip's layout: one line that scrolls sideways, whatever the number of tabs. */
const stripLayout = (pane) => {
  const strip = pane.querySelector('[role="tablist"]').style
  return `${strip.display} ${strip.flexWrap} ${strip.overflowX}`
}

test('the registry holds the six tabs in order, the Board and the Decisions scrolling by themselves', () => {
  assert.deepEqual(
    TABS.map(({ id, label, scrolls, shown }) => `${id} ${label} scrolls=${scrolls} shown=${shown}`),
    [
      'overview tab.overview scrolls=false shown=true',
      'board tab.board scrolls=true shown=true',
      'decisions tab.decisions scrolls=true shown=true',
      'members tab.members scrolls=false shown=true',
      'graph tab.graph scrolls=false shown=true',
      'history tab.history scrolls=false shown=true',
    ],
  )
  for (const { id, label, view, shown } of TABS) {
    assert.ok(label in MESSAGES.en && label in MESSAGES['pt-BR'], `${id}: ${label} in both catalogs`)
    if (shown) assert.equal(typeof view, 'function', `${id} has a view`)
  }
})

test('the tab strip shows only the shown entries, on one line', async () => {
  const hidden = { id: 'hidden-probe', label: 'tab.hiddenProbe', view: null, scrolls: false, shown: false }
  TABS.splice(2, 0, hidden)
  MESSAGES.en['tab.hiddenProbe'] = 'Hidden'
  MESSAGES['pt-BR']['tab.hiddenProbe'] = 'Oculto'
  try {
    let { pane } = await shipPane()
    assert.deepEqual(tabLabels(pane), ['Overview', 'Board', 'Decisions', 'Members', 'Graph', 'Raw'])
    assert.equal(tabLabels(pane).includes('Hidden'), false)
    assert.equal(stripLayout(pane), 'flex nowrap auto')
    await cleanup()
    ;({ pane } = await shipPane('pt-BR'))
    assert.deepEqual(tabLabels(pane), ['Visão geral', 'Board', 'Decisões', 'Membros', 'Grafo', 'Raw'])
    assert.equal(tabLabels(pane).includes('Grafo'), true)
    assert.equal(tabLabels(pane).includes('Oculto'), false)
  } finally {
    const idx = TABS.indexOf(hidden)
    if (idx !== -1) TABS.splice(idx, 1)
    delete MESSAGES.en['tab.hiddenProbe']
    delete MESSAGES['pt-BR']['tab.hiddenProbe']
  }
})

test('a throwaway tab needs one registry entry and one catalog key', async () => {
  function Probe({ detail }) {
    return React.createElement('p', { 'data-probe': '' }, `probe of ${detail.id}`)
  }
  const entry = { id: 'probe', label: 'tab.probe', view: Probe, scrolls: false, shown: true }
  TABS.splice(4, 0, entry)
  MESSAGES.en['tab.probe'] = 'Probe'
  MESSAGES['pt-BR']['tab.probe'] = 'Sonda'
  try {
    let { pane } = await shipPane()
    assert.deepEqual(tabLabels(pane), ['Overview', 'Board', 'Decisions', 'Members', 'Probe', 'Graph', 'Raw'])
    assert.equal(stripLayout(pane), 'flex nowrap auto', 'seven tabs keep the one-line strip')
    const strip = pane.querySelector('[role="tablist"]')
    strip.children[0].focus()
    await act(async () => {
      strip.children[0].dispatchEvent(new window.KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true, cancelable: true }))
    })
    assert.equal(strip.children[6].getAttribute('aria-selected'), 'true', 'the arrow keys reach the seventh tab')
    await click(button(pane, 'Probe'))
    assert.equal(textOf(pane.querySelector('[data-probe]')), 'probe of sw1')
    assert.equal(pane.querySelector('[data-probe]').parentElement.style.overflowY, 'auto', 'the tab body scrolls it')
    await cleanup()

    entry.scrolls = true
    ;({ pane } = await shipPane('pt-BR'))
    await click(button(pane, 'Sonda'))
    assert.equal(textOf(pane.querySelector('[data-probe]')), 'probe of sw1')
    assert.notEqual(pane.querySelector('[data-probe]').parentElement.style.overflowY, 'auto', 'it scrolls by itself')
  } finally {
    TABS.splice(TABS.indexOf(entry), 1)
    delete MESSAGES.en['tab.probe']
    delete MESSAGES['pt-BR']['tab.probe']
  }
})
