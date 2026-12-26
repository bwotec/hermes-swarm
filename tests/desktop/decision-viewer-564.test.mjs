// The larger view of a Decision's pictures. One view per card: previous and next, a zoom bar, and
// the pictures side by side with one checkbox each. jsdom has no layout, so the room of the view and the
// natural sizes are given here. Never pass a DOM node, a document or a window to assert.*.
import assert from 'node:assert/strict'
import { afterEach, beforeEach, test } from 'node:test'

import { PLUGIN_PATH, act, cleanup, click, textOf } from './harness.mjs'
import { decision, lostAnswer, openDecisions } from './decisions-backend.mjs'

const { MESSAGES } = await import(new URL(`file://${PLUGIN_PATH}`).href)

const ROOM = { width: 600, height: 400 }
const box = window.HTMLElement.prototype
const native = { offsetWidth: Object.getOwnPropertyDescriptor(box, 'offsetWidth'), offsetHeight: Object.getOwnPropertyDescriptor(box, 'offsetHeight') }
beforeEach(() => {
  Object.defineProperty(box, 'offsetWidth', { configurable: true, get: () => ROOM.width })
  Object.defineProperty(box, 'offsetHeight', { configurable: true, get: () => ROOM.height })
})
afterEach(async () => {
  await cleanup()
  Object.defineProperties(box, native)
})

const CAPTIONS = ['Before', 'After', 'Phone', 'Print']
const FILES = Object.fromEntries(CAPTIONS.map((_, i) => [`1:${i + 1}`, { mime: 'image/png', data: `QUF${i}` }]))
const src = (k) => `data:image/png;base64,QUF${k - 1}`
const imagesOf = (n) => CAPTIONS.slice(0, n).map((caption, i) => ({ k: i + 1, caption }))
const card = (pane, n) => pane.querySelector(`[data-decision="${n}"]`)
const press = (pane, n, name) => click(card(pane, n).querySelector(`[data-decision-control="${name}"]`))
const thumb = (pane, k) => card(pane, 1).querySelector(`[data-decision-image="${k}"]`)
const imageReads = (env) => env.paths().filter((p) => p.includes('/images/'))
const view = () => document.querySelector('[role="dialog"]')
const nameOf = (el) => el.getAttribute('aria-label') ?? textOf(el.closest('label') ?? el)
const inView = (name) => [...view().querySelectorAll('button')].find((el) => nameOf(el) === name)
/** Press a button of the view as a person does: it takes the focus first. */
const use = async (name) => {
  assert.equal(inView(name)?.disabled, false, `the view has an enabled button "${name}"`)
  inView(name).focus()
  await click(inView(name))
}
const pictures = () => [...view().querySelectorAll('img')].map((el) => [el.getAttribute('alt'), el.getAttribute('src')])
const widths = () => [...view().querySelectorAll('img')].map((el) => Math.round(parseFloat(el.style.width)))
const title = () => textOf(view().querySelector('h2'))
const zoom = () => view().querySelector('select')
const zoomShown = () => textOf(zoom().selectedOptions[0])
const checks = () => [...view().querySelectorAll('input[type="checkbox"]')]
const check = (caption) => click(checks().find((el) => textOf(el.closest('label')) === caption))
const pick = (value) =>
  act(async () => {
    zoom().value = value
    zoom().dispatchEvent(new window.Event('change', { bubbles: true }))
  })
/** The browser drew the pictures of card 1; each has the natural size `sizes` gives it (900 x 800 by default). */
const drawn = (pane, sizes = {}) =>
  act(async () => {
    for (const el of card(pane, 1).querySelectorAll('[data-decision-image]')) {
      const [width, height] = sizes[el.dataset.decisionImage] ?? [900, 800]
      const img = el.querySelector('img')
      Object.defineProperties(img, { naturalWidth: { configurable: true, value: width }, naturalHeight: { configurable: true, value: height } })
      img.dispatchEvent(new window.Event('load'))
    }
  })
/** Card 1 with `n` pictures, opened with More, and the view opened on picture `k` (0 leaves it closed). */
async function openView(n, k = 1, { sizes, ...options } = {}) {
  const opened = await openDecisions([decision(1, { images: imagesOf(n) }), decision(2), decision(3)], {
    ...options,
    before: (env, api) => {
      Object.assign(api.images, FILES)
      options.before?.(env, api)
    },
  })
  await press(opened.pane, 1, 'more')
  await drawn(opened.pane, sizes)
  if (k) await click(thumb(opened.pane, k))
  return opened
}

test('previous and next walk through the pictures, with the position and the caption, in both languages', async () => {
  for (const [language, previous, next, of] of [['en', 'Previous', 'Next', 'of'], ['pt-BR', 'Anterior', 'Próxima', 'de']]) {
    const { env } = await openView(4, 2, { language })
    assert.deepEqual(pictures(), [['After', src(2)]], 'it opens on the clicked picture')
    assert.equal(title(), 'After')
    assert.equal(document.activeElement === inView(language === 'en' ? 'Close' : 'Fechar'), true, 'the focus moves into the view')
    assert.match(textOf(view()), new RegExp(`2 ${of} 4`))
    await use(next)
    await use(next)
    assert.deepEqual([pictures(), title(), inView(next).disabled, inView(previous).disabled], [[['Print', src(4)]], 'Print', true, false])
    assert.match(textOf(view()), new RegExp(`4 ${of} 4`))
    for (let i = 0; i < 3; i += 1) await use(previous)
    assert.deepEqual([title(), inView(next).disabled, inView(previous).disabled], ['Before', false, true])
    assert.equal(imageReads(env).length, 4, 'no picture is read twice')
    await cleanup()
    env.unload()
  }
})

test('one picture: a zoom bar and Close, no side buttons, no position and no mosaic', async () => {
  await openView(1)
  assert.deepEqual([...view().querySelectorAll('button')].map(nameOf), ['Zoom out', 'Zoom in', 'Close'])
  assert.equal(/1 of 1/.test(textOf(view())), false)
})

test('the view opens in Fit, which shows the whole picture and never enlarges it', async () => {
  await openView(3, 1, { sizes: { 1: [900, 800], 2: [160, 120], 3: [6000, 100] } })
  assert.deepEqual([zoomShown(), widths()], ['Fit (50%)', [450]], '400 px of height for 800')
  await use('Next')
  assert.deepEqual([zoomShown(), widths()], ['Fit (100%)', [160]])
  await use('Next')
  assert.deepEqual([zoomShown(), widths()], ['Fit (10%)', [600]])
})

test('zoom out and in step through the presets from the size Fit gives, and stop at the ends', async () => {
  await openView(2, 1, { sizes: { 1: [900, 500] } })
  assert.equal(zoomShown(), 'Fit (67%)')
  await use('Zoom out')
  assert.deepEqual([zoomShown(), widths(), inView('Zoom out').disabled], ['50%', [450], true])
  assert.equal(document.activeElement === inView('Zoom in'), true, 'the focus moves off the button that turned off')
  for (const [text, width] of [['100%', 900], ['200%', 1800], ['400%', 3600]]) {
    await use('Zoom in')
    assert.deepEqual([zoomShown(), widths()], [text, [width]])
  }
  assert.equal(inView('Zoom in').disabled, true)
  assert.equal(document.activeElement === inView('Zoom out'), true)
  await pick('fit')
  assert.deepEqual([zoomShown(), widths()], ['Fit (67%)', [600]])
  assert.deepEqual([...zoom().options].map(textOf), ['Fit (67%)', '50%', '100%', '200%', '400%'])
})

test('another picture starts in Fit again', async () => {
  await openView(2)
  await pick('400')
  await use('Next')
  assert.equal(zoomShown(), 'Fit (50%)')
})

test('side by side: every picture with its caption and one zoom for all, then back to the picture before it', async () => {
  for (const [language, together, single, none] of [
    ['en', 'Side by side', 'One at a time', 'Check at least one image'],
    ['pt-BR', 'Lado a lado', 'Uma por vez', 'Marque ao menos uma imagem'],
  ]) {
    const { env } = await openView(4, 3, { language, sizes: { 2: [1200, 1600] } })
    await use(together)
    assert.deepEqual(pictures(), CAPTIONS.map((caption, i) => [caption, src(i + 1)]))
    assert.deepEqual(checks().map((el) => [textOf(el.closest('label')), el.checked]), CAPTIONS.map((caption) => [caption, true]))
    assert.deepEqual(widths(), [225, 300, 225, 225], 'one scale for all: the largest at which each fits its tile')
    await pick('200')
    assert.deepEqual(widths(), [1800, 2400, 1800, 1800])
    await check('After')
    await check('Print')
    assert.deepEqual([pictures(), zoom().value], [[['Before', src(1)], ['Phone', src(3)]], '200'])
    await use(single)
    assert.deepEqual([title(), checks().length], ['Phone', 0])
    await use(together)
    assert.deepEqual(checks().map((el) => el.checked), [true, false, true, false], 'the choice is kept while the view is open')
    await check('Before')
    await check('Phone')
    assert.deepEqual([pictures(), textOf(view()).includes(none)], [[], true])
    await use(language === 'en' ? 'Close' : 'Fechar')
    await click(document.querySelector('[data-decision-image="1"]'))
    assert.deepEqual([title(), zoom().value], ['Before', 'fit'], 'closing forgets the mosaic and the zoom')
    await use(together)
    assert.deepEqual(checks().map((el) => el.checked), [true, true, true, true])
    assert.equal(imageReads(env).length, 4)
    await cleanup()
    env.unload()
  }
})

test('a picture that is loading or failed says so in both views, and the others keep working', async () => {
  let arrive
  const late = new Promise((resolve) => { arrive = resolve })
  const { env, pane } = await openView(4, 0, {
    before: (e, api) => {
      api.images['1:2'] = lostAnswer()
      const inner = e.backend.handle
      e.backend.handle = (path, opts) => (path.endsWith('/images/3') ? late.then(() => inner(path, opts)) : inner(path, opts))
    },
  })
  await click(thumb(pane, 1))
  await use('Next')
  assert.deepEqual([title(), pictures()], ['After', []])
  assert.match(textOf(view()), /Could not load the image/)
  assert.deepEqual([zoomShown(), inView('Zoom in').disabled, inView('Zoom out').disabled], ['Fit', true, true])
  await use('Next')
  assert.match(textOf(view()), /Loading the image/)
  await use('Side by side')
  assert.deepEqual(pictures(), [['Before', src(1)], ['Print', src(4)]])
  assert.match(textOf(view()), /Could not load the image.*Loading the image/)
  assert.equal(zoomShown(), 'Fit (50%)')
  await act(async () => arrive())
  await env.tick()
  assert.deepEqual(pictures().map(([caption]) => caption), ['Before', 'Phone', 'Print'])
  assert.equal(imageReads(env).length, 4)
  await act(async () => thumb(pane, 1).querySelector('img').dispatchEvent(new window.Event('error')))
  assert.deepEqual(pictures().map(([caption]) => caption), ['Phone', 'Print'], 'bytes the browser cannot draw')
})

test('a revision with fewer pictures keeps the view open on its last one, never old bytes under a new caption', async () => {
  const { env, api, pane } = await openView(4, 4)
  const opened = view()
  api.images = { '1:1': { mime: 'image/png', data: 'TkVX' }, '1:2': { mime: 'image/png', data: 'TkVY' } }
  api.patch(1, { rev: 2, images: [{ k: 1, caption: 'New one' }, { k: 2, caption: 'New two' }] })
  await env.tick()
  assert.deepEqual([title(), pictures()], ['New two', [['New two', 'data:image/png;base64,TkVY']]])
  assert.equal(view() === opened, true, 'the same view, so the focus never lands behind it')
  assert.deepEqual([inView('Next').disabled, inView('Previous').disabled], [true, false])
  await use('Side by side')
  await check('New two')
  api.images = { '1:1': { mime: 'image/png', data: 'TEFTVA==' } }
  api.patch(1, { rev: 3, images: [{ k: 1, caption: 'Only' }] })
  await env.tick()
  assert.deepEqual([title(), pictures(), checks().length], ['Only', [['Only', 'data:image/png;base64,TEFTVA==']], 0])
  assert.equal(inView('Next') === undefined, true, 'one picture has no side buttons')
  await use('Close')
  assert.equal(document.activeElement === thumb(pane, 1), true, 'picture 4 is gone: the focus is on the one left')
})

test('a picture taken out of the mosaic stays out after a revision, until another picture takes its place', async () => {
  const { env, api } = await openView(3)
  await use('Side by side')
  await check('After')
  api.patch(1, { rev: 2, title: 'Same pictures' })
  await env.tick()
  assert.deepEqual(checks().map((el) => el.checked), [true, false, true])
  assert.deepEqual(pictures().map(([caption]) => caption), ['Before', 'Phone'])
  api.patch(1, { rev: 3, images: [{ k: 1, caption: 'Before' }, { k: 2, caption: 'After, corrected' }, { k: 3, caption: 'Phone' }] })
  await env.tick()
  assert.deepEqual(checks().map((el) => el.checked), [true, true, true])
})

test('closing gives the focus back to the picture that opened the view', async () => {
  const { pane } = await openView(3, 2)
  await use('Next')
  await use('Close')
  assert.equal(view() === null, true)
  assert.equal(document.activeElement === thumb(pane, 2), true)
})

test('a Swarm that closes while the view is open takes the view with it and leaves the focus in the list', async () => {
  const { env, api, pane } = await openView(2)
  for (const n of [1, 2, 3]) api.withdraw(n, 'Swarm closed')
  env.backend.swarm('sw1').state = 'closed'
  await env.tick()
  assert.equal(view() === null, true)
  assert.equal(document.activeElement === pane.querySelector('[data-decisions-group="withdrawn"] button'), true)
})

test('staged answers, an open form and its note stay as they were', async () => {
  const { pane } = await openView(2, 0)
  await press(pane, 2, 'agree')
  await press(pane, 3, 'choose')
  const note = card(pane, 3).querySelector('textarea')
  await act(async () => {
    Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set.call(note, 'keep me')
    note.dispatchEvent(new window.Event('input', { bubbles: true }))
  })
  await click(card(pane, 3).querySelector('input[value="B"]'))
  await click(thumb(pane, 1))
  await use('Side by side')
  await check('Before')
  await pick('200')
  await use('Close')
  assert.equal(card(pane, 2).dataset.staged, 'A')
  assert.deepEqual([card(pane, 3).querySelector('input:checked').value, card(pane, 3).querySelector('textarea').value], ['B', 'keep me'])
})

test('every control of the view has a name, and its texts exist in both languages', async () => {
  await openView(2)
  await use('Side by side')
  assert.equal([...view().querySelectorAll('button, select, input')].every((el) => nameOf(el).length > 1), true)
  const keys = Object.keys(MESSAGES.en).filter((key) => key.startsWith('decisions.viewer.'))
  assert.equal(keys.length, 10, keys.join(', '))
  for (const key of keys) assert.notEqual(MESSAGES['pt-BR'][key], undefined, key)
})