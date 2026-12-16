import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { afterEach, test } from 'node:test'

import { PLUGIN_PATH, act, cleanup, hasButton, loadFakeSdk, openPane, setup } from './harness.mjs'

afterEach(cleanup)

const { MESSAGES, resolveLanguage, translate } = await import(new URL(`file://${PLUGIN_PATH}`).href)
const placeholders = (text) => [...text.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort()

test('en and pt-BR have exactly the same keys, none empty', () => {
  const en = Object.keys(MESSAGES.en).sort()
  const pt = Object.keys(MESSAGES['pt-BR']).sort()
  assert.deepEqual(pt, en)
  assert.deepEqual(Object.keys(MESSAGES).sort(), ['en', 'pt-BR'])
  for (const lang of ['en', 'pt-BR']) {
    for (const [key, value] of Object.entries(MESSAGES[lang])) assert.ok(value.trim(), `${lang} ${key} is empty`)
  }
})

test('every translation keeps the placeholders of its English string', () => {
  for (const [key, value] of Object.entries(MESSAGES.en)) {
    assert.deepEqual(placeholders(MESSAGES['pt-BR'][key]), placeholders(value), key)
  }
})

test('a string missing in pt-BR or an unknown language falls back to English, then to the key', () => {
  const saved = MESSAGES['pt-BR']['empty.start']
  delete MESSAGES['pt-BR']['empty.start']
  try {
    assert.equal(translate('pt-BR', 'empty.start'), MESSAGES.en['empty.start'])
  } finally {
    MESSAGES['pt-BR']['empty.start'] = saved
  }
  assert.equal(translate('fr', 'empty.start'), MESSAGES.en['empty.start'])
  assert.equal(translate('pt-BR', 'no.such.key'), 'no.such.key')
  assert.equal(translate('en', 'chip.running', { n: 3 }), 'Swarm: 3 running')
})

test('every literal key the plugin translates exists in the English catalog', () => {
  const source = readFileSync(PLUGIN_PATH, 'utf8')
  const keys = [...source.matchAll(/\bt\('([\w.]+)'/g)].map((m) => m[1])
  assert.ok(keys.length > 20, `found ${keys.length} keys`)
  for (const key of keys) assert.ok(key in MESSAGES.en, key)
  for (const prefix of ['state', 'status', 'count', 'role', 'run', 'kind', 'tab', 'error']) {
    assert.ok(Object.keys(MESSAGES.en).some((k) => k.startsWith(`${prefix}.`)), prefix)
  }
})

async function emptyStateButton(language, hostLocale, hermesLanguage = null) {
  const { fake } = await loadFakeSdk()
  const env = await setup({ language, hermesLanguage })
  await act(async () => {
    fake.locale = hostLocale
  })
  await env.tick()
  const pane = await openPane(env)
  return { pane, env }
}

test('the language follows config.language, and auto follows the host locale', async () => {
  let { pane } = await emptyStateButton('pt-BR', 'en')
  assert.ok(hasButton(pane, 'Rascunhar um Swarm no chat'), 'pt-BR setting wins over an English host')
  await cleanup()

  ;({ pane } = await emptyStateButton('en', 'pt-br'))
  assert.ok(hasButton(pane, 'Draft a Swarm in chat'), 'en setting wins over a Portuguese host')
  await cleanup()

  ;({ pane } = await emptyStateButton('auto', 'pt-br'))
  assert.ok(hasButton(pane, 'Rascunhar um Swarm no chat'), 'auto follows a Portuguese host')
  await cleanup()

  ;({ pane } = await emptyStateButton('auto', 'fr'))
  assert.ok(hasButton(pane, 'Draft a Swarm in chat'), 'auto falls back to English for other host languages')
  await cleanup()

  const cases = [
    ['en', 'pt-br', 'pt', 'Draft a Swarm in chat', 'en setting wins over Portuguese host and hermes_language'],
    ['pt-BR', 'en', 'en', 'Rascunhar um Swarm no chat', 'pt-BR setting wins over English host and hermes_language'],
    ['auto', 'en', 'pt', 'Rascunhar um Swarm no chat', 'auto follows hermes_language pt'],
    ['auto', 'en', 'pt-BR', 'Rascunhar um Swarm no chat', 'auto follows hermes_language pt-BR'],
    ['auto', 'en', 'pt_br', 'Rascunhar um Swarm no chat', 'auto follows hermes_language pt_br'],
    ['auto', 'en', 'Portuguese', 'Rascunhar um Swarm no chat', 'auto follows hermes_language Portuguese'],
    ['auto', 'fr', 'fr', 'Draft a Swarm in chat', 'auto falls back to English when both signals are French'],
    ['auto', 'en', null, 'Draft a Swarm in chat', 'auto stays English when hermes_language is null'],
  ]
  for (const [language, hostLocale, hermesLanguage, label, note] of cases) {
    const res = await emptyStateButton(language, hostLocale, hermesLanguage)
    try {
      assert.ok(hasButton(res.pane, label), note)
    } finally {
      await cleanup()
      res.env.unload()
    }
  }
})

test('resolveLanguage matches Portuguese host locales and hermes_language values, and respects overrides', () => {
  const portuguese = [
    'PT',
    'pt-BR',
    'pt-PT',
    'Pt_Br',
    ' Portuguese ',
    'PORTUGUÊS',
    'Portugues',
    'Brazilian',
    'BRASILEIRO',
  ]
  for (const value of portuguese) {
    assert.equal(resolveLanguage('auto', value, null), 'pt-BR', `hostLocale=${JSON.stringify(value)}`)
    assert.equal(resolveLanguage('auto', 'en', value), 'pt-BR', `hermesLanguage=${JSON.stringify(value)}`)
  }
  for (const value of ['fr', '', null]) {
    assert.equal(resolveLanguage('auto', value, null), 'en', `hostLocale=${JSON.stringify(value)}`)
    assert.equal(resolveLanguage('auto', 'en', value), 'en', `hermesLanguage=${JSON.stringify(value)}`)
    assert.equal(resolveLanguage('auto', value, value), 'en', `both=${JSON.stringify(value)}`)
  }
  for (const [setting, hostLocale, hermesLanguage, expected] of [
    ['en', 'pt-BR', 'pt', 'en'],
    ['en', 'Portuguese', 'BRASILEIRO', 'en'],
    ['pt-BR', 'en', 'en', 'pt-BR'],
    ['pt-BR', 'fr', null, 'pt-BR'],
  ]) {
    assert.equal(resolveLanguage(setting, hostLocale, hermesLanguage), expected, `${setting}/${hostLocale}/${hermesLanguage}`)
  }
})
