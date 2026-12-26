// The pictures of a Decision. They are read when More opens, one request each, and shown with
// their captions; a click shows one larger. Never pass a DOM node, a document or a window to assert.*.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import { PLUGIN_PATH, act, button, cleanup, click, textOf } from './harness.mjs'
import { decision, lostAnswer, openDecisions } from './decisions-backend.mjs'

afterEach(cleanup)

const { MESSAGES } = await import(new URL(`file://${PLUGIN_PATH}`).href)

const card = (pane, n) => pane.querySelector(`[data-decision="${n}"]`)
const press = (pane, n, name) => click(card(pane, n).querySelector(`[data-decision-control="${name}"]`))
const thumbs = (pane, n) => [...card(pane, n).querySelectorAll('[data-decision-image] img')]
const shown = (pane, n) => thumbs(pane, n).map((el) => [el.getAttribute('alt'), el.getAttribute('src')])
const imageReads = (env) => env.paths().filter((p) => p.includes('/images/'))
const larger = () => document.querySelector('[role="dialog"]')

const IMAGES = [{ k: 1, caption: 'Before: two rows' }, { k: 2, caption: 'After: one row' }]
const FILES = { '1:1': { mime: 'image/png', data: 'QUFB' }, '1:2': { mime: 'image/webp', data: 'QkJC' } }
const SOURCES = [['Before: two rows', 'data:image/png;base64,QUFB'], ['After: one row', 'data:image/webp;base64,QkJC']]
const open = (options = {}, overrides = {}) =>
  openDecisions([decision(1, { images: IMAGES, ...overrides }), decision(2)], {
    ...options,
    before: (env, api) => {
      Object.assign(api.images, FILES)
      options.before?.(env, api)
    },
  })

test('More reads each image once and shows it with its caption as the alternative text', async () => {
  const { env, pane } = await open()
  await env.tick()
  assert.deepEqual(imageReads(env), [], 'no bytes before More is open')
  await press(pane, 1, 'more')
  assert.deepEqual(imageReads(env), ['/swarms/sw1/decisions/1/images/1', '/swarms/sw1/decisions/1/images/2'])
  assert.deepEqual(shown(pane, 1), SOURCES)
  assert.match(textOf(card(pane, 1)), /Before: two rows.*After: one row/, 'the caption is on screen too')
  await env.tick()
  await press(pane, 1, 'more')
  await press(pane, 1, 'more')
  assert.deepEqual(shown(pane, 1), SOURCES)
  assert.equal(imageReads(env).length, 2, 'polling and opening it again read nothing')
})

test('the closed card says how many images wait behind More, in both languages', async () => {
  for (const [language, one, two] of [
    ['en', '1 image in More', '2 images in More'],
    ['pt-BR', '1 imagem em Mais', '2 imagens em Mais'],
  ]) {
    const { env, api, pane } = await open({ language })
    assert.equal(textOf(card(pane, 1)).includes(two), true, `${language}: ${textOf(card(pane, 1))}`)
    assert.equal(/image|imagem|imagens/.test(textOf(card(pane, 2))), false, `${language}: nothing on a card without images`)
    api.patch(1, { images: IMAGES.slice(0, 1) })
    await env.tick()
    assert.equal(textOf(card(pane, 1)).includes(one), true, language)
    await press(pane, 1, 'more')
    assert.equal(textOf(card(pane, 1)).includes(one), false, `${language}: the images themselves are there now`)
    await cleanup()
    env.unload()
  }
})

test('an image opens larger and closes with a button in the language of the pane', async () => {
  for (const [language, close] of [['en', 'Close'], ['pt-BR', 'Fechar']]) {
    const { env, pane } = await open({ language })
    await press(pane, 1, 'more')
    assert.equal(larger() === null, true)
    await click(thumbs(pane, 1)[1].closest('button'))
    const view = larger()
    assert.deepEqual([...view.querySelectorAll('img')].map((el) => [el.getAttribute('alt'), el.getAttribute('src')]), [SOURCES[1]])
    assert.equal(view.getAttribute('lang'), language)
    assert.match(textOf(view), /After: one row/)
    assert.equal([...view.querySelectorAll('button')].filter((el) => textOf(el) === close).length, 1, 'one way to close it')
    await env.tick()
    assert.equal(larger() === null, false, 'a poll leaves it open')
    await click(button(larger(), close))
    assert.equal(larger() === null, true)
    assert.equal(document.activeElement === thumbs(pane, 1)[1].closest('button'), true, 'the focus is back on the image')
    await cleanup()
    env.unload()
  }
})

test('a backend without the route and a failed read each show a short text and no broken picture', async () => {
  for (const [language, missing, failed] of [
    ['en', 'The running Hermes dashboard cannot show this image.', 'Could not load the image. Close and open More to try again.'],
    ['pt-BR', 'O dashboard do Hermes em execução não consegue mostrar esta imagem.', 'Não foi possível carregar a imagem. Feche e abra Mais para tentar de novo.'],
  ]) {
    const { env, api, pane } = await open({ language, before: (_, a) => { delete a.images['1:1']; a.images['1:2'] = lostAnswer() } })
    await press(pane, 1, 'more')
    assert.deepEqual(shown(pane, 1), [], language)
    const text = textOf(card(pane, 1))
    for (const part of ['Before: two rows', missing, 'After: one row', failed]) assert.equal(text.includes(part), true, `${language}: "${part}" in ${text}`)
    api.images['1:2'] = FILES['1:2']
    await press(pane, 1, 'more')
    await press(pane, 1, 'more')
    assert.deepEqual(shown(pane, 1), [SOURCES[1]], `${language}: opening More again tries again`)
    await cleanup()
    env.unload()
  }
})

test('bytes the browser cannot draw become the same short text', async () => {
  const { env, pane } = await open()
  await press(pane, 1, 'more')
  await act(async () => thumbs(pane, 1)[0].dispatchEvent(new window.Event('error')))
  assert.deepEqual(shown(pane, 1), [SOURCES[1]])
  assert.match(textOf(card(pane, 1)), /Before: two rows ?Could not load the image\./)
  await press(pane, 1, 'more')
  await press(pane, 1, 'more')
  assert.equal(imageReads(env).filter((p) => p.endsWith('/1/images/1')).length, 2, 'opening More again reads it again')
})

test('a revision brings its own images, and bytes of another revision are never shown under an old caption', async () => {
  const { env, api, pane } = await open()
  await press(pane, 1, 'more')
  api.images = { '1:1': { mime: 'image/jpeg', data: 'Q0ND' } }
  api.patch(1, { rev: 2, images: [{ k: 1, caption: 'Now' }] })
  await env.tick()
  assert.deepEqual(shown(pane, 1), [['Now', 'data:image/jpeg;base64,Q0ND']])
  api.items.find((d) => d.n === 2).images = [{ k: 1, caption: 'Old caption' }]
  api.patch(2, {})
  await env.tick()
  api.images['2:1'] = { mime: 'image/png', data: 'RERE', rev: 2 } // the Lead revised D2 after the list was read
  await press(pane, 2, 'more')
  assert.deepEqual(shown(pane, 2), [])
})

test('answered, withdrawn and closed: the images stay readable', async () => {
  const past = { status: 'withdrawn', withdrawn_at: 1_800_000_500, withdraw_reason: 'Swarm closed' }
  const { pane } = await open({ state: 'closed' }, past)
  await click(pane.querySelector('[data-decisions-group="withdrawn"] button'))
  await press(pane, 1, 'more')
  assert.deepEqual(shown(pane, 1), SOURCES)
})

test('the image texts exist in both languages', () => {
  const keys = Object.keys(MESSAGES.en).filter((key) => key.startsWith('decisions.image'))
  assert.equal(keys.length, 6, keys.join(', '))
  for (const key of keys) assert.notEqual(MESSAGES['pt-BR'][key], undefined, key)
})
