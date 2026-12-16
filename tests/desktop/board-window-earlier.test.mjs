// Load earlier chunks loaded history with 0 /messages requests, then pages API; en/pt-BR counts, loading, failed, Retry.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'
import { absent, button, cleanup, click, hasButton, member, openPane, settle, setup, textOf } from './harness.mjs'
import { setScopeFrom } from './board-scope.mjs'

afterEach(cleanup)

const roster = [member('coordinator', { role: 'coordinator' }), member('impl-1'), member('verifier', { role: 'verifier' })]
const el = (root, sel) => { const n = root.querySelector(sel); if (!n) throw new Error(`missing ${sel}`); return n }
const shownSeqs = (pane) => [...pane.querySelectorAll('[data-seq]')].map((n) => Number(n.getAttribute('data-seq')))
const messagesCalls = (env) => env.paths().filter((p) => p.includes('/messages'))
const makePosts = (n) => Array.from({ length: n }, (_, i) => ({ author: i % 2 === 0 ? 'coordinator' : 'impl-1', text: `post ${i + 1}` }))
const dbUnavailable = () => Object.assign(new Error('503 db_unavailable'), { status: 503, body: { detail: { code: 'db_unavailable', message: 'down' } } })

async function openBoard(posts, language = 'en') {
  const env = await setup({ language, swarms: [{ id: 'sw1', title: 'Ship', members: roster, posts }] })
  const pane = await openPane(env)
  await click(button(pane, /Ship/))
  await env.tick()
  await click(button(pane, 'Board'))
  return { env, pane }
}

function controlMessages(env) {
  const orig = env.backend.handle
  const held = []
  const ctrl = {
    hold: false,
    fail: false,
    heldCount: () => held.length,
    async releaseAll() { for (const go of held.splice(0)) go(); await settle() },
    restore() { ctrl.hold = false; ctrl.fail = false; env.backend.handle = orig },
  }
  env.backend.handle = (requestPath, opts) => {
    if (requestPath.includes('/messages')) {
      if (ctrl.fail) throw dbUnavailable()
      if (ctrl.hold) { const ans = orig(requestPath, opts); return new Promise((resolve) => held.push(() => resolve(ans))) }
    }
    return orig(requestPath, opts)
  }
  return ctrl
}

test('Load earlier reveals loaded posts in 100-post chunks with zero /messages requests, then pages from API', async () => {
  const { env, pane } = await openBoard(makePosts(550))
  assert.deepEqual([el(pane, '[data-board-earlier]').getAttribute('data-state'), absent(pane, '[data-board-earlier-count]')], ['idle', true])

  await click(button(pane, 'Load earlier'))
  let seqs = shownSeqs(pane)
  assert.deepEqual([seqs.length, seqs[0], seqs.at(-1), absent(pane, '[data-board-earlier-count]')], [200, 251, 450, true])
  await click(button(pane, 'Load earlier'))
  seqs = shownSeqs(pane)
  assert.deepEqual([seqs.length, seqs[0], seqs.at(-1), absent(pane, '[data-board-earlier-count]')], [200, 151, 350, true])

  await click(el(pane, '[data-jump-latest]'))
  seqs = shownSeqs(pane)
  assert.deepEqual([seqs.length, seqs[0], seqs.at(-1), textOf(el(pane, '[data-board-earlier-count]'))], [200, 351, 550, '200 earlier posts not shown'])

  env.clearCalls()
  await click(button(pane, 'Load earlier'))
  seqs = shownSeqs(pane)
  assert.deepEqual([seqs.length, seqs[0], seqs.at(-1), messagesCalls(env).length], [200, 251, 450, 0])
  assert.equal(textOf(el(pane, '[data-board-earlier-count]')), '100 earlier posts not shown')

  await click(button(pane, 'Load earlier'))
  seqs = shownSeqs(pane)
  assert.deepEqual([seqs.length, seqs[0], seqs.at(-1), messagesCalls(env).length, absent(pane, '[data-board-earlier-count]')], [200, 151, 350, 0, true])

  await click(button(pane, 'Load earlier'))
  seqs = shownSeqs(pane)
  assert.deepEqual(messagesCalls(env), ['/swarms/sw1/messages?before_seq=151&limit=100'])
  assert.deepEqual([seqs.length, seqs[0], seqs.at(-1), absent(pane, '[data-board-earlier-count]')], [200, 51, 250, true])

  env.clearCalls()
  await click(button(pane, 'Load earlier'))
  seqs = shownSeqs(pane)
  assert.deepEqual(messagesCalls(env), ['/swarms/sw1/messages?before_seq=51&limit=100'])
  assert.deepEqual([seqs.length, seqs[0], seqs.at(-1), absent(pane, '[data-board-earlier]')], [200, 1, 200, true])
})

const LOCALES = [
  ['en', 'Load earlier', 'Retry', '1 earlier post not shown', '201 earlier posts not shown', 'Loading earlier posts…', 'Earlier posts could not be loaded.'],
  ['pt-BR', 'Carregar anteriores', 'Tentar novamente', '1 post anterior não exibido', '201 posts anteriores não exibidos', 'Carregando posts anteriores…', 'Não foi possível carregar os posts anteriores.'],
]

for (const [language, load, retry, one, many, loading, failed] of LOCALES) {
  test(`${language}: Load earlier states (idle/loading/failed), singular/plural counts, and single-page Retry`, async () => {
    const { env, pane } = await openBoard(makePosts(401), language)
    const ctrl = controlMessages(env)
    assert.deepEqual([el(pane, '[data-board-earlier]').getAttribute('data-state'), absent(pane, '[data-board-earlier-count]')], ['idle', true])

    ctrl.hold = true
    env.clearCalls()
    await click(button(el(pane, '[data-board-earlier]'), load))
    const stLoading = el(pane, '[data-board-earlier] [role="status"]')
    assert.deepEqual([el(pane, '[data-board-earlier]').getAttribute('data-state'), textOf(stLoading), stLoading.getAttribute('aria-live')], ['loading', loading, null])
    assert.equal(hasButton(el(pane, '[data-board-earlier]'), load), true)
    await click(button(el(pane, '[data-board-earlier]'), load))
    assert.deepEqual([ctrl.heldCount(), messagesCalls(env).length], [1, 1])

    ctrl.hold = false
    await ctrl.releaseAll()
    assert.deepEqual([el(pane, '[data-board-earlier]').getAttribute('data-state'), absent(pane, '[data-board-earlier] [role="status"]')], ['idle', true])
    assert.deepEqual([shownSeqs(pane)[0], shownSeqs(pane).at(-1)], [102, 301])

    ctrl.fail = true
    env.clearCalls()
    await click(button(el(pane, '[data-board-earlier]'), load))
    const stFailed = el(pane, '[data-board-earlier] [role="status"]')
    assert.deepEqual([el(pane, '[data-board-earlier]').getAttribute('data-state'), textOf(stFailed), stFailed.getAttribute('aria-live')], ['failed', failed, null])
    assert.deepEqual([hasButton(el(pane, '[data-board-earlier]'), retry), hasButton(pane, load)], [true, false])
    assert.deepEqual([shownSeqs(pane)[0], shownSeqs(pane).at(-1)], [102, 301])

    ctrl.restore()
    env.clearCalls()
    await click(button(el(pane, '[data-board-earlier]'), retry))
    assert.deepEqual(messagesCalls(env), ['/swarms/sw1/messages?before_seq=102&limit=100'])
    assert.deepEqual([el(pane, '[data-board-earlier]').getAttribute('data-state'), hasButton(pane, load)], ['idle', true])
    assert.deepEqual([shownSeqs(pane)[0], shownSeqs(pane).at(-1)], [2, 201])

    await click(button(el(pane, '[data-board-earlier]'), load))
    assert.deepEqual([shownSeqs(pane)[0], shownSeqs(pane).at(-1), absent(pane, '[data-board-earlier]')], [1, 200, true])

    await click(el(pane, '[data-jump-latest]'))
    assert.equal(textOf(el(pane, '[data-board-earlier-count]')), many)
    env.clearCalls()
    await click(button(el(pane, '[data-board-earlier]'), load))
    await click(button(el(pane, '[data-board-earlier]'), load))
    assert.equal(textOf(el(pane, '[data-board-earlier-count]')), one)
    await click(button(el(pane, '[data-board-earlier]'), load))
    assert.deepEqual([shownSeqs(pane)[0], absent(pane, '[data-board-earlier]'), messagesCalls(env).length], [1, true, 0])
  })
}

test('off-screen count reflects loaded visible posts under active filters', async () => {
  const posts = Array.from({ length: 350 }, (_, i) => ({ author: i < 250 ? 'impl-1' : 'verifier', text: `p${i + 1}` }))
  const { env, pane } = await openBoard(posts)
  await click(el(pane, '[data-board-filter-toggle]'))

  await setScopeFrom(pane, 'impl-1')
  assert.deepEqual([shownSeqs(pane).length, textOf(el(pane, '[data-board-earlier-count]'))], [200, '50 earlier posts not shown'])

  env.clearCalls()
  await click(button(pane, 'Load earlier'))
  assert.deepEqual([shownSeqs(pane).length, absent(pane, '[data-board-earlier]'), messagesCalls(env).length], [200, true, 0])

  await setScopeFrom(pane, 'verifier')
  assert.deepEqual([shownSeqs(pane).length, absent(pane, '[data-board-earlier]')], [100, true])
})
