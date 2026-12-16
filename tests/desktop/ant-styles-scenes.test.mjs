// Empty-state PNG scene selection (H1-H3), exact en/pt-BR alt text,
// 144x96 box with pixelated rendering, persistence across pane/profile events, and PNG integrity.
import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { createHash } from 'node:crypto'
import { afterEach, test } from 'node:test'
import { pathToFileURL } from 'node:url'

import {
  PLUGIN_PATH, absent, act, cleanup, fakeBackend, loadFakeSdk, loadPlugin, makeCtx, openPane,
  setDocumentHidden, setup, unmount,
} from './harness.mjs'

afterEach(cleanup)
const { pickEmptyScene } = await import(pathToFileURL(PLUGIN_PATH).href)

const SCENES = {
  H1: {
    roll: 0, width: 142, height: 96, sha256: '7e37eb1747cd65ff3d8ba65be71b2e809544e14f50817dbb393d123a8bed4579',
    en: 'An anthill cut open: ants asleep, the queen dozing on her throne.',
    'pt-BR': 'Um formigueiro em corte: formigas dormindo, a rainha cochilando no trono.',
  },
  H2: {
    roll: 0.34, width: 116, height: 86, sha256: 'c74daed0bc58cef5f84d01ae166304a6fcd4edc0c1948fbaef3b0b16cf1f5bbf',
    en: 'An ant on top of an anthill, looking through a spyglass.',
    'pt-BR': 'Uma formiga no alto do formigueiro, olhando por uma luneta.',
  },
  H3: {
    roll: 0.67, width: 122, height: 96, sha256: '9a3b8e9f5df7bc2f3a524b1e6181e22484d69f52a4a7506e34bcf8b897dba367',
    en: 'A small anthill on a patch of grass: the queen at the door, a worker sweeping the path.',
    'pt-BR': 'Um pequeno formigueiro num gramado: a rainha na porta, uma operária varrendo o caminho.',
  },
}
const SCENE_IDS = Object.keys(SCENES)
const ROLL_CASES = [[0, 'H1'], [0.34, 'H2'], [0.67, 'H3'], [0.999, 'H3']]
const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

function parsePng(src) {
  const prefix = 'data:image/png;base64,'
  assert.equal(src.startsWith(prefix), true, 'PNG base64 data URI')
  const bytes = Buffer.from(src.slice(prefix.length), 'base64')
  assert.equal(bytes.length >= 33 && bytes.subarray(0, 8).equals(PNG_SIG), true, 'PNG signature')
  const chunks = new Map()
  for (let off = 8; off + 12 <= bytes.length; ) {
    const [len, type] = [bytes.readUInt32BE(off), bytes.toString('ascii', off + 4, off + 8)]
    chunks.set(type, bytes.subarray(off + 8, off + 8 + len))
    off += 12 + len
    if (type === 'IEND') break
  }
  const [ihdr, plte, trns] = [chunks.get('IHDR'), chunks.get('PLTE'), chunks.get('tRNS')]
  assert.equal(ihdr !== undefined && plte !== undefined && trns !== undefined && plte.length % 3 === 0, true, 'PNG chunks')
  const colours = new Set()
  for (let i = 0; i < plte.length; i += 3) colours.add((plte[i] << 16) | (plte[i + 1] << 8) | plte[i + 2])
  return {
    width: ihdr.readUInt32BE(0), height: ihdr.readUInt32BE(4), colourType: ihdr[9],
    distinctColours: colours.size, hasAlphaZero: trns.includes(0), sha256: createHash('sha256').update(bytes).digest('hex'),
  }
}

async function withRoll(roll, fn) {
  const saved = Math.random
  Math.random = () => roll
  try { return await fn() } finally { Math.random = saved }
}

test('pickEmptyScene maps thirds to H1-H3 and returns a valid scene for out-of-range rolls', () => {
  assert.equal(typeof pickEmptyScene, 'function', 'pickEmptyScene is exported')
  for (const [roll, expected] of ROLL_CASES) assert.equal(pickEmptyScene(roll), expected, String(roll))
  for (const roll of [-1, 1, 2, Number.NaN, Infinity, -Infinity]) {
    assert.equal(SCENE_IDS.includes(pickEmptyScene(roll)), true, `out-of-range roll ${String(roll)}`)
  }
})

test('empty state picks H1-H3 from Math.random, renders exact DOM/alt in en and pt-BR, and embeds valid PNGs', async () => {
  const srcs = new Map()
  for (const [roll, id] of ROLL_CASES) {
    await withRoll(roll, async () => {
      const env = await setup({ language: 'en', swarms: [] })
      try {
        const pane = await openPane(env)
        const imgs = [...pane.querySelectorAll('img[data-empty-scene]')]
        assert.equal(imgs.length, 1, `roll ${roll}: exactly one empty scene img`)
        const [img, box] = [imgs[0], imgs[0].parentElement]
        assert.equal(img.getAttribute('data-empty-scene'), id, `roll ${roll}: scene ${id}`)
        assert.equal(absent(pane, '[data-anthill]') && absent(pane, 'svg'), true, `${id}: no anthill or svg`)
        assert.equal(img.hasAttribute('aria-hidden') || Boolean(box?.hasAttribute('aria-hidden')), false, `${id}: no aria-hidden`)
        assert.deepEqual([box?.style.width, box?.style.height, box?.style.alignItems, box?.style.justifyContent], ['144px', '96px', 'center', 'center'], `${id}: 144x96 centred box`)
        assert.equal(img.style.imageRendering, 'pixelated', `${id}: pixelated`)
        assert.equal(img.getAttribute('alt'), SCENES[id].en, `${id}: en alt`)

        const src = img.getAttribute('src') ?? ''
        srcs.set(id, src)
        const png = parsePng(src)
        assert.deepEqual([png.width, png.height], [SCENES[id].width, SCENES[id].height], `${id}: IHDR size`)
        assert.deepEqual([Number(img.getAttribute('width')), Number(img.getAttribute('height'))], [png.width, png.height], `${id}: img attrs`)
        assert.equal(png.colourType, 3, `${id}: indexed colour type 3`)
        assert.equal(png.distinctColours > 0 && png.distinctColours <= 64, true, `${id}: <= 64 distinct PLTE colours`)
        assert.equal(png.hasAlphaZero, true, `${id}: tRNS alpha 0`)
        assert.equal(png.sha256, SCENES[id].sha256, `${id}: sha256`)
      } finally { await cleanup(); env.unload() }
    })
  }
  const totalLen = [...srcs.values()].reduce((sum, src) => sum + src.length, 0)
  assert.equal(srcs.size === 3 && totalLen < 20000, true, `3 scenes combined src length ${totalLen} < 20000`)

  for (const id of SCENE_IDS) {
    await withRoll(SCENES[id].roll, async () => {
      const env = await setup({ language: 'pt-BR', swarms: [] })
      try {
        const pane = await openPane(env)
        const img = pane.querySelector('img[data-empty-scene]')
        assert.equal(img !== null, true, `${id} pt-BR: img present`)
        assert.deepEqual([img.getAttribute('data-empty-scene'), img.getAttribute('alt')], [id, SCENES[id]['pt-BR']])
      } finally { await cleanup(); env.unload() }
    })
  }
})

test('chosen scene stays fixed across close/reopen, hide/show, and profile switch with no storage write or extra timer', async () => {
  const [saved, storageSets] = [Math.random, []]
  let env
  try {
    Math.random = () => 0.1
    const [{ fake }, plugin] = [await loadFakeSdk(), await loadPlugin()]
    fake.reset()
    const backend = fakeBackend({ swarms: [] })
    const fakeCtx = makeCtx(backend)
    const origSet = fakeCtx.ctx.storage.set
    fakeCtx.ctx.storage.set = (...args) => { storageSets.push(args); return origSet(...args) }
    plugin.register(fakeCtx.ctx)
    env = { plugin, backend, fake, ...fakeCtx }

    const sceneOf = (root) => root.querySelector('img[data-empty-scene]')?.getAttribute('data-empty-scene') ?? null
    let pane = await openPane(env)
    assert.equal(sceneOf(pane), 'H1', 'initial open')
    assert.equal(env.liveIntervals().length, 1, 'single polling interval')

    Math.random = () => 0.9
    await act(async () => env.fake.lastWorkspace().options.onClose())
    await unmount(pane)
    await env.tick()
    pane = await openPane(env)
    assert.equal(sceneOf(pane), 'H1', 'after close and reopen')

    await act(async () => env.fake.pane('plugin-workspace:swarm-board').set(false))
    await setDocumentHidden(true); await env.tick()
    await setDocumentHidden(false)
    await act(async () => env.fake.pane('plugin-workspace:swarm-board').set(true))
    await env.tick()
    assert.equal(sceneOf(pane), 'H1', 'after hide and show')

    await act(async () => env.fake.profile.set('work'))
    await env.tick()
    assert.equal(sceneOf(pane), 'H1', 'after profile switch')
    assert.deepEqual([storageSets.length, env.liveIntervals().length], [0, 1], 'zero storage writes, 1 polling interval')
  } finally { await cleanup(); env?.unload(); Math.random = saved }
})
