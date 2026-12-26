// The pictures of the work in the Overview: the newest ones that Members attached to their posts, read when the
// section is on screen, shown large and two side by side in the viewer of the Decisions tab.
// Never pass a DOM node, a document or a window to assert.*.
import assert from 'node:assert/strict'
import { afterEach, beforeEach, test } from 'node:test'

import { PLUGIN_PATH, absent, act, button, cleanup, click, fakeBackend, hasButton, httpError, member, openPane, run, setDocumentHidden, setup, textOf } from './harness.mjs'

const { deltaDetail, fullDetail, joinParts } = await import(new URL(`file://${PLUGIN_PATH}`).href)

const native = globalThis.IntersectionObserver
let watched = []
/** The browser's own watcher of what is on screen, which jsdom lacks. `show` says that every watched element is. */
class Watcher {
  constructor(tell) {
    this.tell = tell
  }
  observe(element) {
    this.element = element
    watched.push(this)
  }
  disconnect() {
    watched = watched.filter((one) => one !== this)
  }
}
const show = (isIntersecting = true) => act(async () => watched.forEach((one) => one.tell([{ isIntersecting }])))
beforeEach(() => {
  watched = []
  globalThis.IntersectionObserver = Watcher
})
afterEach(async () => {
  await cleanup()
  globalThis.IntersectionObserver = native
})

const COPY = {
  en: { title: 'Images of the work', compare: 'Compare', together: 'Side by side', close: 'Close', image: 'Image: ', gone: 'The image is no longer kept.', loading: 'Loading the image…', lost: 'This image is no longer kept.', failed: 'Could not load the image. Change the tab and come back to try again.' },
  'pt-BR': { title: 'Imagens do trabalho', compare: 'Comparar', together: 'Lado a lado', close: 'Fechar', image: 'Imagem: ', gone: 'A imagem não está mais guardada.', loading: 'Carregando a imagem…', lost: 'Esta imagem não está mais guardada.', failed: 'Não foi possível carregar a imagem. Troque de aba e volte para tentar de novo.' },
}
const CAPTIONS = ['First version', 'Photos', 'Green button', 'Price', 'Final']
const src = (seq) => `data:image/png;base64,QUF${seq}`

/** An engine that keeps the four newest pictures of each Swarm, as the real one does. */
function picturedBackend(options = {}) {
  const backend = fakeBackend({
    ...options,
    swarms: [
      {
        id: 'sw1',
        title: 'Bakery',
        members: [member('coordinator', { role: 'coordinator' }), member('coder-1', { status: 'working', run_state: 'running' })],
        runs: [run('coordinator'), run('coder-1', { ended_at: 1_800_000_100, end_status: 'completed' })],
        plan: { threads: [{ title: 'Page', tasks: [{ title: 'Cards', owner: 'coder-1' }] }] },
        ...options.swarm,
      },
    ],
  })
  const { detail, handle } = backend
  const known = { isOn: true, fails: new Set(), hold: null }
  const kept = (swarm) => (swarm.state === 'active' ? swarm.posts.filter((post) => post.picture).slice(-4) : [])
  backend.known = known
  backend.show = (caption) => {
    const seq = backend.addPost('sw1', { author: 'coder-1', text: `[checkpoint] ${caption}` })
    backend.swarm('sw1').posts.at(-1).picture = caption
    return seq
  }
  /** The posts of an answer; turned off, none names its picture. */
  const named = (answer) => (known.isOn || !answer.messages ? answer : { ...answer, messages: answer.messages.map(({ picture, ...post }) => post) })
  backend.detail = (swarm, query) => {
    const answer = named(detail(swarm, query))
    if (answer.unchanged || !known.isOn || !swarm.posts.some((post) => post.picture)) return answer
    return { ...answer, pictures: kept(swarm).map(({ seq, picture, created_at }) => ({ seq, caption: picture, at: created_at })) }
  }
  backend.handle = (path, opts) => {
    if (path === '/swarms/sw2/pictures/1') return { seq: 1, mime: 'image/png', data: 'T1RIRVI=' }
    const seq = Number(/^\/swarms\/sw1\/pictures\/(\d+)$/.exec(path)?.[1])
    if (!known.isOn && /^\/swarms(\?|$)/.test(path)) {
      // The setting is part of the token of the list, and the list says that it is off.
      const { rev, ...list } = handle(path.replace(/[?&]rev=.*$/, ''), opts)
      const off = `off ${rev}`
      return path.endsWith(`rev=${encodeURIComponent(off)}`) ? { rev: off, unchanged: true } : { rev: off, ...list, work_pictures: false }
    }
    if (!seq) return named(handle(path, opts))
    if (!known.isOn) throw httpError(404, 'not_found', 'off')
    if (known.fails.has(seq)) throw httpError(503, 'db_unavailable', 'busy')
    if (!kept(backend.swarm('sw1')).some((post) => post.seq === seq)) throw httpError(404, 'not_found', 'gone')
    const answer = { seq, mime: 'image/png', data: `QUF${seq}` }
    return known.hold ? known.hold.then(() => answer) : answer
  }
  return backend
}

async function open(count, options = {}) {
  const backend = picturedBackend(options)
  for (const caption of CAPTIONS.slice(0, count)) backend.show(caption)
  options.before?.(backend)
  const env = await setup({ ...options, backend })
  const pane = await openPane(env)
  await click(pane.querySelector('[data-swarm-row="sw1"]'))
  await env.tick()
  return { env, backend, pane }
}
const section = (pane) => pane.querySelector('[data-overview-section="pictures"]')
const reads = (env) => env.paths().filter((path) => path.includes('/pictures/'))
const thumbs = (pane) => [...section(pane).querySelectorAll('[data-work-picture] img')]
const shown = (pane) => thumbs(pane).map((el) => [el.getAttribute('alt'), el.getAttribute('src')])
const fold = (pane) => section(pane).querySelector('button[aria-expanded]')
/** Whether the section is open, what its button says, and how many images and Compare buttons it has. */
const folding = (pane) => [fold(pane).getAttribute('aria-expanded'), textOf(fold(pane)), section(pane).querySelectorAll('[data-work-shot]').length, [...section(pane).querySelectorAll('button')].filter((el) => /^Compar/.test(textOf(el))).length]
const thumb = (pane, seq) => section(pane).querySelector(`[data-work-picture="${seq}"]`)
const view = () => document.querySelector('[role="dialog"]')
const inView = () => [...view().querySelectorAll('img')].map((el) => el.getAttribute('src'))
const captions = (pane) => [...pane.querySelectorAll('[data-post-picture]')].map(textOf)
/** Load and draw every post of the Board, and give the captions, newest first. */
async function allCaptions(env, pane) {
  await tab(pane, 'board')
  while (hasButton(pane, /Load earlier/)) {
    await click(button(pane, /Load earlier/))
    await env.tick(0)
  }
  return captions(pane)
}
const tab = (pane, name) => click(pane.querySelector(`[data-tab="${name}"]`))

for (const [language, c] of Object.entries(COPY)) {
  test(`${language}: the Overview shows the pictures oldest first, with time, caption and a link to the post`, async () => {
    const { env, pane } = await open(3, { language })
    await show()
    assert.match(textOf(section(pane)), new RegExp(`^${c.title} 3`))
    assert.deepEqual(shown(pane), [1, 2, 3].map((seq) => [CAPTIONS[seq - 1], src(seq)]))
    for (const [i, el] of [...section(pane).querySelectorAll('[data-work-shot]')].entries()) {
      assert.match(textOf(el), new RegExp(`^\\S.* · #${i + 1} ?${CAPTIONS[i]}$`))
      assert.equal(el.querySelector('time') === null, false)
    }
    await click(section(pane).querySelector('[data-picture-post="2"]'))
    assert.equal(pane.querySelector('[data-tab="board"]').getAttribute('aria-selected'), 'true')
    assert.equal(pane.querySelector('article[data-seq="2"]').getAttribute('data-focused'), 'true')
    env.unload()
  })

  test(`${language}: the heading folds the section to its name and number, and opens it again`, async () => {
    const { pane } = await open(3, { language })
    await show()
    assert.deepEqual(folding(pane), ['true', `${c.title} 3`, 3, 1], 'open at first')
    const heading = fold(pane)
    heading.focus()
    await click(heading)
    assert.deepEqual(folding(pane), ['false', `${c.title} 3`, 0, 0])
    assert.equal(textOf(section(pane)), `${c.title} 3`)
    assert.equal(document.activeElement === heading, true, 'the focus stays')
    await click(heading)
    assert.deepEqual(folding(pane), ['true', `${c.title} 3`, 3, 1])
    assert.equal(document.activeElement === heading, true)
    assert.equal(heading.contains(button(section(pane), c.compare)), false, 'one button never lies inside the other')
  })

  test(`${language}: Compare opens the two newest side by side, and the others are a click away`, async () => {
    const { pane } = await open(4, { language })
    await show()
    await click(button(section(pane), c.compare))
    assert.equal(view().getAttribute('lang'), language)
    assert.match(textOf(view()), new RegExp(c.together))
    assert.deepEqual(inView(), [src(3), src(4)])
    const boxes = [...view().querySelectorAll('input[type="checkbox"]')]
    assert.deepEqual(boxes.map((el) => el.checked), [false, false, true, true])
    for (const [i, el] of boxes.entries()) assert.match(textOf(el.closest('label')), new RegExp(`^\\S.* · ${CAPTIONS[i]} · #${i + 1}$`))
    await click(boxes[0])
    await click(boxes[3])
    assert.deepEqual(inView(), [src(1), src(3)], 'any two')
    await click(button(view(), c.close))
    assert.equal(view() === null, true)
    assert.equal(document.activeElement === button(section(pane), c.compare), true, 'the focus is back on the button')
  })

  test(`${language}: a post says that it had a picture, and when it is no longer kept`, async () => {
    const { env, backend, pane } = await open(5, { language })
    await tab(pane, 'board')
    const line = (seq) => textOf(pane.querySelector(`article[data-seq="${seq}"] [data-post-picture]`))
    assert.equal(line(1), `${c.image}First version · ${c.gone}`)
    assert.equal(line(2), `${c.image}Photos`)
    const plain = backend.addPost('sw1', { author: 'coder-1', text: 'no picture' })
    backend.show('Sixth')
    await env.tick()
    assert.equal(line(2), `${c.image}Photos · ${c.gone}`, 'also a post that was read before')
    assert.equal(absent(pane, `article[data-seq="${plain}"] [data-post-picture]`), true)
  })

  test(`${language}: a picture that is on its way, was removed or cannot be read says so and keeps its place`, async () => {
    let arrive
    const { backend, pane } = await open(3, {
      language,
      before: ({ known }) => {
        known.hold = new Promise((resolve) => (arrive = resolve))
        known.fails.add(2)
      },
    })
    const removed = backend.swarm('sw1').posts[0]
    delete removed.picture
    await show()
    const words = () => [...section(pane).querySelectorAll('[data-work-shot] [role="status"]')].map(textOf)
    assert.deepEqual(words(), [c.lost, c.failed, c.loading])
    await act(async () => arrive())
    assert.deepEqual(words(), [c.lost, c.failed])
    assert.deepEqual(shown(pane), [['Green button', src(3)]])
  })
}

test('without a picture, or with an engine that names none, the section is not there', async () => {
  const { pane } = await open(0)
  assert.equal(section(pane) === null, true)
  assert.equal(absent(pane, '[data-overview-section="progress"]'), false)
  await cleanup()
  const off = await open(2, { before: ({ known }) => (known.isOn = false) })
  assert.equal(section(off.pane) === null, true)
  await tab(off.pane, 'board')
  assert.equal(captions(off.pane).length, 0)
})

test('one picture has no Compare', async () => {
  const { pane } = await open(1)
  await show()
  assert.equal(shown(pane).length, 1)
  assert.equal(hasButton(section(pane), 'Compare'), false)
})

test('the bytes are read only while the section is on screen, each picture once', async () => {
  const { env, backend, pane } = await open(2)
  await env.tick()
  assert.deepEqual(reads(env), [], 'the section is below the fold')
  await show()
  const first = ['/swarms/sw1/pictures/1', '/swarms/sw1/pictures/2']
  assert.deepEqual(reads(env), first)
  await env.tick()
  await show(false)
  assert.equal(thumbs(pane).length, 2, 'what was read stays')
  backend.show('Later')
  await env.tick()
  assert.deepEqual(reads(env), first, 'a new one waits too')
  assert.equal(section(pane).querySelectorAll('[data-work-shot]').length, 3)
  await show()
  assert.deepEqual(reads(env), [...first, '/swarms/sw1/pictures/3'])
  await tab(pane, 'board')
  assert.equal(watched.length, 0, 'nothing is watched on another tab')
  await tab(pane, 'overview')
  await show()
  assert.equal(reads(env).length, 3, 'a visit to another tab reads nothing again')
})

test('the heading is a plain button, and the pane keeps no key from it', async () => {
  const { pane } = await open(2)
  const heading = fold(pane)
  assert.deepEqual([heading.tagName, heading.type], ['BUTTON', 'button'])
  assert.equal(heading.style.outlineOffset, '-2px', 'the card would cut a focus ring outside the button')
  for (const key of ['Enter', ' ', 'Tab', 'Escape']) {
    const event = new window.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })
    await act(async () => heading.dispatchEvent(event))
    assert.equal(event.defaultPrevented, false, key)
  }
  assert.equal(heading.getAttribute('aria-expanded'), 'true')
})

test('the choice holds on another tab, for another Swarm and after a restart', async () => {
  const { env, backend, pane } = await open(2)
  await click(fold(pane))
  await tab(pane, 'board')
  await tab(pane, 'overview')
  assert.equal(folding(pane)[0], 'false')
  backend.addSwarm({ id: 'sw2', title: 'Other', members: [member('coordinator', { role: 'coordinator' }), member('coder-1', { status: 'working', run_state: 'running' })], runs: [run('coder-1', { ended_at: 1_800_000_100, end_status: 'completed' })] })
  backend.addPost('sw2', { author: 'coordinator', text: 'look' })
  backend.swarm('sw2').posts[0].picture = 'Other shot'
  await click(button(pane, 'Swarms'))
  await env.tick()
  await click(pane.querySelector('[data-swarm-row="sw2"]'))
  await env.tick()
  assert.deepEqual(folding(pane), ['false', 'Images of the work 1', 0, 0])
  assert.equal(env.ctx.storage.get('overview.pictures', null), false)
  await cleanup()

  const again = await open(2, { storage: { 'overview.pictures': false } })
  assert.equal(folding(again.pane)[0], 'false')
  await click(fold(again.pane))
  assert.equal(again.env.ctx.storage.get('overview.pictures', null), true)
})

test('without a stored choice, or with a broken one, the section is open', async () => {
  for (const stored of [null, 'no', 0, {}]) {
    const { env, pane } = await open(2, { storage: stored === null ? {} : { 'overview.pictures': stored } })
    assert.equal(folding(pane)[0], 'true', JSON.stringify(stored))
    assert.deepEqual(env.ctx.storage.get('overview.pictures', null), stored, 'a look stores nothing')
    await cleanup()
  }
})

test('folded, no image is read, also when a new one arrives, and opening reads them', async () => {
  const { env, backend, pane } = await open(2, { storage: { 'overview.pictures': false } })
  await show()
  await env.tick()
  assert.deepEqual(reads(env), [])
  backend.show('Later')
  await env.tick()
  assert.deepEqual(folding(pane), ['false', 'Images of the work 3', 0, 0], 'it counts the new one and stays folded')
  assert.deepEqual(reads(env), [])
  await click(fold(pane))
  assert.deepEqual(reads(env), [1, 2, 3].map((seq) => `/swarms/sw1/pictures/${seq}`))
  assert.equal(thumbs(pane).length, 3)
  await click(fold(pane))
  backend.show('Last')
  await env.tick()
  assert.equal(reads(env).length, 3)
  await click(fold(pane))
  assert.deepEqual(reads(env).slice(3), ['/swarms/sw1/pictures/4'], 'one that was read is kept')
  assert.equal(thumbs(pane).length, 4)
})

test('where the browser cannot say what is on screen, the pictures are read at once', async () => {
  delete globalThis.IntersectionObserver
  const { pane } = await open(2)
  assert.equal(thumbs(pane).length, 2)
})

test('a picture opens large, alone, with its neighbours a press away', async () => {
  const { pane } = await open(3)
  await show()
  await click(thumb(pane, 2))
  assert.deepEqual(inView(), [src(2)])
  assert.match(textOf(view().querySelector('h2')), /^\S.* · Photos · #2$/)
  await click(view().querySelector('[data-viewer="next"]'))
  assert.deepEqual(inView(), [src(3)])
  await click(button(view(), 'Side by side'))
  assert.deepEqual(inView(), [src(1), src(2), src(3)], 'as in a Decision')
  await click(button(view(), 'Close'))
  assert.equal(document.activeElement === thumb(pane, 2), true)
})

test('an open viewer keeps its pictures when a fifth one arrives and when the Swarm closes', async () => {
  const { env, backend, pane } = await open(4)
  await show()
  await click(thumb(pane, 1))
  backend.show('Final')
  await env.tick()
  assert.deepEqual(inView(), [src(1)])
  backend.setState('sw1', 'closed')
  await env.tick()
  assert.deepEqual(inView(), [src(1)])
  await click(button(view(), 'Close'))
  assert.equal(view() === null, true)
  assert.equal(section(pane) === null, true, 'then the section goes')
})

test('after the oldest picture is gone the focus goes to Compare', async () => {
  const { env, backend, pane } = await open(4)
  await show()
  await click(thumb(pane, 1))
  backend.show('Final')
  await env.tick()
  await click(button(view(), 'Close'))
  assert.equal(document.activeElement === button(section(pane), 'Compare'), true)
  assert.deepEqual(shown(pane).map(([caption]) => caption), CAPTIONS.slice(1))
})

test('another Swarm whose post has the same number never shows the picture of this one', async () => {
  const { env, backend, pane } = await open(2)
  await show()
  const other = backend.addSwarm({ id: 'sw2', title: 'Other', members: [member('coordinator', { role: 'coordinator' }), member('coder-1', { status: 'working', run_state: 'running' })], runs: [run('coder-1', { ended_at: 1_800_000_100, end_status: 'completed' })] })
  backend.addPost('sw2', { author: 'coder-1', text: '[checkpoint] other' })
  other.posts[0].picture = 'Other shot'
  await click(button(pane, 'Swarms'))
  await env.tick()
  await click(pane.querySelector('[data-swarm-row="sw2"]'))
  await env.tick()
  assert.deepEqual(shown(pane), [], 'nothing of the first Swarm is shown before the read')
  await show()
  assert.equal(reads(env).at(-1), '/swarms/sw2/pictures/1')
  assert.deepEqual(shown(pane), [['Other shot', 'data:image/png;base64,T1RIRVI=']])
})

test('a picture that is gone does not close the Swarm on screen', async () => {
  const { env, backend, pane } = await open(2)
  delete backend.swarm('sw1').posts[0].picture
  await show()
  assert.equal(section(pane) === null, false)
  await env.tick()
  assert.equal(section(pane) === null, false)
})

// Two hundred posts are the newest page, so the pictures of these Swarms are on an older one.
const buried = ({ addPosts }) => addPosts('sw1', 230)
const ALL = ['Image: Final', 'Image: Price', 'Image: Green button', 'Image: Photos', 'Image: First version · The image is no longer kept.']

test('turned off, no loaded post keeps its caption, also one from an older page', async () => {
  const { env, backend, pane } = await open(5, { before: buried })
  assert.deepEqual(await allCaptions(env, pane), ALL)
  backend.known.isOn = false
  await env.tick()
  assert.deepEqual(captions(pane), [])
  assert.deepEqual(await allCaptions(env, pane), [])
  assert.equal(absent(pane, 'article[data-seq="1"]'), false, 'the older posts can be loaded again')
})

test('turned on, every loaded post knows its picture, kept or not, also one from an older page', async () => {
  const { env, backend, pane } = await open(5, { before: (engine) => (buried(engine), (engine.known.isOn = false)) })
  assert.deepEqual(await allCaptions(env, pane), [])
  backend.known.isOn = true
  await env.tick()
  assert.deepEqual(await allCaptions(env, pane), ALL)
})

test('a change of the setting reaches a Swarm that ended, which no poll reads', async () => {
  const { env, backend, pane } = await open(2)
  backend.setState('sw1', 'closed')
  await env.tick()
  await tab(pane, 'board')
  assert.equal(captions(pane).length, 2)
  backend.known.isOn = false
  await env.tick()
  assert.equal(captions(pane).length, 0)
  backend.known.isOn = true
  await env.tick()
  assert.equal(captions(pane).length, 2)
})

test('a change of the setting reaches every Swarm that the pane left and kept', async () => {
  const { env, backend, pane } = await open(2)
  backend.addSwarm({ id: 'sw2', title: 'Other', members: [member('coordinator', { role: 'coordinator' })] })
  await click(button(pane, 'Swarms'))
  await env.tick()
  backend.known.isOn = false
  await env.tick()
  for (const id of ['sw2', 'sw1']) {
    if (!pane.querySelector('[data-swarm-row]')) await click(button(pane, 'Swarms'))
    await click(pane.querySelector(`[data-swarm-row="${id}"]`))
    await env.tick()
  }
  await tab(pane, 'board')
  assert.equal(captions(pane).length, 0)
})

test('a change that one list told is not hidden by the token of the other list', async () => {
  const { env, backend, pane } = await open(2)
  const ended = backend.addSwarm({ id: 'sw2', title: 'Ended', state: 'closed', members: [member('coordinator', { role: 'coordinator' })] })
  backend.addPost('sw2', { author: 'coordinator', text: 'look' })
  ended.posts[0].picture = 'Shot'
  await click(button(pane, 'Swarms'))
  await env.tick()
  await click(pane.querySelector('[data-swarm-row="sw1"]'))
  await env.tick()
  backend.known.isOn = false // told by the list of the active Swarms
  await env.tick()
  backend.known.isOn = true // told by the whole list, whose last answer was before all this
  await click(button(pane, 'Swarms'))
  await click(pane.querySelector('[data-swarm-row="sw2"]'))
  await env.tick()
  await tab(pane, 'board')
  assert.equal(captions(pane).length, 1)
  backend.known.isOn = false
  await env.tick()
  assert.equal(captions(pane).length, 0)
})

test('a Swarm that was left before that read is not kept with its old captions', async () => {
  const { env, backend, pane } = await open(2)
  backend.addSwarm({ id: 'sw2', title: 'Other', members: [member('coordinator', { role: 'coordinator' })] })
  await env.tick()
  const { detail } = backend
  backend.known.isOn = false
  backend.detail = () => {
    throw httpError(503, 'db_unavailable', 'busy')
  }
  await env.tick()
  backend.detail = detail
  for (const id of ['sw2', 'sw1']) {
    await click(button(pane, 'Swarms'))
    await click(pane.querySelector(`[data-swarm-row="${id}"]`))
    await env.tick()
  }
  await tab(pane, 'board')
  assert.equal(captions(pane).length, 0)
})

test('when the read after a change of the setting fails, the next poll reads again', async () => {
  const { env, backend, pane } = await open(2)
  await tab(pane, 'board')
  const { detail } = backend
  backend.known.isOn = false
  backend.detail = () => {
    backend.detail = detail
    throw httpError(503, 'db_unavailable', 'busy')
  }
  await env.tick()
  await env.tick()
  assert.equal(captions(pane).length, 0)
})

test('only a change of the setting brings a full read, and only one', async () => {
  const { env, backend } = await open(2)
  const full = () => env.paths().filter((path) => /^\/swarms\/sw1(\?parts=)?$/.test(path)).length
  const before = full()
  backend.show('Third')
  await env.tick()
  await env.tick()
  assert.equal(full(), before)
  backend.known.isOn = false
  for (let i = 0; i < 3; i += 1) await env.tick()
  assert.equal(full(), before + 1)
})

test('turned off, an open viewer stays until it is closed, and nothing more is read', async () => {
  const { env, backend, pane } = await open(2)
  await show()
  await click(thumb(pane, 1))
  const before = reads(env).length
  backend.known.isOn = false
  await env.tick()
  await env.tick()
  assert.deepEqual(inView(), [src(1)])
  await click(button(view(), 'Close'))
  assert.equal(section(pane) === null, true)
  assert.equal(reads(env).length, before)
})

test('a section that comes back waits until it is seen again', async () => {
  const { env, backend, pane } = await open(2)
  await show()
  backend.known.isOn = false
  backend.addPost('sw1', { text: 'plain' })
  await env.tick()
  assert.equal(section(pane) === null, true)
  backend.known.isOn = true
  backend.addPost('sw1', { text: 'plain' })
  await env.tick()
  assert.equal(section(pane) === null, false)
  assert.equal(reads(env).length, 2, 'not read before the browser says that it is seen')
  await show(false)
  assert.equal(reads(env).length, 2)
  await show()
  assert.equal(thumbs(pane).length, 2)
})

test('nothing is read while the pane itself is not on screen', async () => {
  const { env, pane } = await open(2)
  await setDocumentHidden(true)
  await show()
  assert.deepEqual(reads(env), [])
  await setDocumentHidden(false)
  await env.tick()
  assert.equal(thumbs(pane).length, 2)
})

test('the list follows each answer: a delta without it takes it away, and parts carry it', () => {
  const pictures = [{ seq: 1, caption: 'First', at: 5 }]
  const base = { rev: 2, head_seq: 1, messages: [], overview: { members: [] } }
  assert.deepEqual(fullDetail('sw1', { ...base, pictures }).pictures, pictures)
  assert.equal(fullDetail('sw1', base).pictures, undefined)
  const held = fullDetail('sw1', { ...base, pictures })
  assert.equal(deltaDetail(held, base).pictures, undefined, 'the setting was turned off')
  const res = { ...base, parts: [{ token: 'a', key: 'overview', value: {} }, { token: 'b', key: 'pictures', value: pictures }] }
  assert.deepEqual(joinParts(res).pictures, pictures)
})
