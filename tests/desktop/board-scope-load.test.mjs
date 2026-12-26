// Board scope loading: panel open loads 0 pages; filters start load; partial bar and Retry.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'
import { absent, button, cleanup, click, member, openPane, settle, setup, textOf, type } from './harness.mjs'

afterEach(cleanup)

const roster = [member('coordinator', { role: 'coordinator' }), member('impl-1'), member('verifier', { role: 'verifier' })]
const el = (root, sel) => { const n = root.querySelector(sel); if (!n) throw new Error(`missing ${sel}`); return n }
const shownSeqs = (pane) => [...pane.querySelectorAll('[data-seq]')].map((n) => Number(n.getAttribute('data-seq')))
const messagesCalls = (env) => env.paths().filter((p) => p.includes('/messages'))

function dbUnavailable() {
  return Object.assign(new Error('503 db_unavailable: database unavailable'), {
    status: 503,
    body: { detail: { code: 'db_unavailable', message: 'database unavailable' } },
  })
}

function fiveHundredPosts() {
  return Array.from({ length: 500 }, (_, i) => {
    const seq = i + 1
    if (seq === 12) return { author: 'verifier', text: 'early-needle-12', mentions: [], mention_all: false }
    if (seq === 15) return { author: 'coordinator', text: '@all early broadcast', mentions: [], mention_all: true }
    if (seq % 10 === 0) return { author: 'coordinator', text: `note ${seq}`, mentions: [], mention_all: false }
    return { author: 'impl-1', text: `step ${seq}`, mentions: [], mention_all: false }
  })
}

async function openBoard(posts, { language = 'en' } = {}) {
  const env = await setup({ language, swarms: [{ id: 'sw1', title: 'Ship', members: roster, posts }] })
  const pane = await openPane(env)
  await click(button(pane, /Ship/))
  await env.tick()
  await click(button(pane, 'Board'))
  return { env, pane }
}

function interceptMessages(env) {
  const orig = env.backend.handle
  const held = []
  const ctrl = {
    holdMatch: null,
    failMatch: null,
    heldCount: () => held.length,
    async releaseAll() {
      for (const go of held.splice(0)) go()
      await settle()
    },
    restore() {
      ctrl.holdMatch = null
      ctrl.failMatch = null
      env.backend.handle = orig
    },
  }
  env.backend.handle = (requestPath, opts) => {
    if (requestPath.includes('/messages')) {
      if (ctrl.failMatch && requestPath.includes(ctrl.failMatch)) throw dbUnavailable()
      if (ctrl.holdMatch && requestPath.includes(ctrl.holdMatch)) {
        const answer = orig(requestPath, opts)
        return new Promise((resolve) => held.push(() => resolve(answer)))
      }
    }
    return orig(requestPath, opts)
  }
  return ctrl
}

test('opening the filter panel sends 0 /messages requests; Member chip, category, and search each start the load', async () => {
  const cases = [
    ['member chip', async (pane) => click(el(pane, '[data-member-chip="verifier"]')), [15, 12]],
    ['category', async (pane) => click(el(pane, '[data-board-category="broadcast"]')), [15]],
    ['search', async (pane) => type(el(pane, '[data-board-search]'), 'early-needle-12'), [12]],
  ]
  for (const [label, trigger, expected] of cases) {
    const { env, pane } = await openBoard(fiveHundredPosts())
    env.clearCalls()
    await click(el(pane, '[data-board-filter-toggle]'))
    assert.equal(absent(pane, '[data-board-filter-panel]'), false, `${label}: panel opens`)
    assert.deepEqual(messagesCalls(env), [], `${label}: opening panel sends 0 /messages requests`)

    await trigger(pane)
    assert.equal(messagesCalls(env).length > 0, true, `${label}: starts history load`)
    assert.deepEqual(shownSeqs(pane), expected, `${label}: finds older post`)
    await cleanup()
  }
})

for (const [language, partialText] of [
  ['en', 'partial: 3 of 5 pages'],
  ['pt-BR', 'parcial: 3 de 5 páginas'],
]) {
  test(`${language}: holding page 2 shows "${partialText}" and clears it when history completes`, async () => {
    const { env, pane } = await openBoard(fiveHundredPosts(), { language })
    const ctrl = interceptMessages(env)
    try {
      ctrl.holdMatch = 'before_seq=201'
      await click(el(pane, '[data-board-filter-toggle]'))
      await click(el(pane, '[data-member-chip="impl-1"]'))
      assert.equal(ctrl.heldCount(), 1, 'second page before_seq=201 is held')
      const bar = el(pane, '[data-board-scope-bar]')
      assert.equal(el(pane, '[data-board-feed]').contains(bar), false, 'scope bar sits outside feed')
      assert.equal(textOf(el(pane, '[data-board-scope-partial]')), partialText)

      ctrl.restore()
      await ctrl.releaseAll()
      assert.equal(absent(pane, '[data-board-scope-partial]'), true, 'partial notice gone once complete')
    } finally {
      ctrl.restore()
      await ctrl.releaseAll()
    }
  })
}

test('failing page before_seq=201 keeps shown posts, marks Load earlier failed, and Retry fetches only that page', async () => {
  const posts = fiveHundredPosts()
  const expectedBeforeRetry = posts
    .map((p, i) => ({ seq: i + 1, author: p.author }))
    .filter((p) => p.seq >= 201 && p.author === 'impl-1')
    .map((p) => p.seq)
    .slice(-200)
    .reverse()
  const { env, pane } = await openBoard(posts)
  const ctrl = interceptMessages(env)
  try {
    ctrl.failMatch = 'before_seq=201'
    await click(el(pane, '[data-board-filter-toggle]'))
    await click(el(pane, '[data-member-chip="impl-1"]'))

    assert.deepEqual(shownSeqs(pane), expectedBeforeRetry, 'shown posts stay mounted on error')
    const earlier = el(pane, '[data-board-earlier]')
    assert.equal(earlier.getAttribute('data-state'), 'failed')
    assert.equal(textOf(el(earlier, 'button')), 'Earlier posts could not be loaded. Retry')
    assert.equal(textOf(el(pane, '[data-board-scope-partial]')), 'partial: 3 of 5 pages')

    ctrl.restore()
    env.clearCalls()
    await click(button(el(pane, '[data-board-earlier]'), 'Retry'))
    assert.deepEqual(messagesCalls(env), ['/swarms/sw1/messages?before_seq=201&limit=100'])
    assert.equal(el(pane, '[data-board-earlier]').getAttribute('data-state'), 'idle')
    assert.equal(textOf(el(pane, '[data-board-scope-partial]')), 'partial: 4 of 5 pages')
  } finally {
    ctrl.restore()
  }
})
