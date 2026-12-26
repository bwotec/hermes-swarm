// Board windowing regressions: hold jump target across folds (including target self-fold), restore focus, guard late Load earlier & failure retry.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'
import { absent, button, cleanup, click, fakeFeedLayout, hasButton, member, openPane, scrollFeed, settle, setup, textOf } from './harness.mjs'

afterEach(cleanup)

const roster = [member('coordinator', { role: 'coordinator' }), member('impl-1'), member('verifier', { role: 'verifier' })]
const el = (root, sel) => { const n = root.querySelector(sel); if (!n) throw new Error(`missing ${sel}`); return n }
const shownSeqs = (pane) => [...pane.querySelectorAll('[data-seq]')].map((n) => Number(n.getAttribute('data-seq')))
const messagesCalls = (env) => env.paths().filter((p) => p.includes('/messages'))
const foldedState = (pane, seq) => el(pane, `[data-seq="${seq}"] [data-post-body]`).getAttribute('data-folded')
const offsetInFeed = (pane, seq) => el(pane, `[data-seq="${seq}"]`).getBoundingClientRect().top - el(pane, '[data-board-feed]').getBoundingClientRect().top
const makePosts = (n, special = null) => Array.from({ length: n }, (_, i) => special?.(i + 1) ?? { author: i % 2 === 0 ? 'coordinator' : 'impl-1', text: `post ${i + 1}` })
const longLines = (seq, count) => Array.from({ length: count }, (_, i) => `long #${seq} line ${i + 1}`).join('\n')
const dbUnavailable = () => Object.assign(new Error('503 db_unavailable'), { status: 503, body: { detail: { code: 'db_unavailable', message: 'down' } } })

async function openBoard(posts, layout = null) {
  if (layout) fakeFeedLayout(layout)
  const env = await setup({ swarms: [{ id: 'sw1', title: 'Ship', members: roster, posts }] })
  const pane = await openPane(env)
  await click(button(pane, /Ship/)); await env.tick(); await click(button(pane, 'Board'))
  return { env, pane, feed: el(pane, '[data-board-feed]') }
}

function controlMessages(env) {
  const orig = env.backend.handle; const held = []
  const ctrl = {
    hold: false, heldCount: () => held.length,
    async releaseAll() { for (const h of held.splice(0)) h.resolve(); await settle() },
    async rejectAll(err) { for (const h of held.splice(0)) h.reject(err); await settle() },
    restore() { ctrl.hold = false; env.backend.handle = orig },
  }
  env.backend.handle = (p, opts) => (p.includes('/messages') && ctrl.hold
    ? ((ans) => new Promise((resolve, reject) => held.push({ resolve: () => resolve(ans), reject })))(orig(p, opts))
    : orig(p, opts))
  return ctrl
}

async function withHeldEarlier(fn) {
  const { env, pane } = await openBoard(makePosts(400), { clientHeight: 300, postHeight: 100, fast: true })
  const ctrl = controlMessages(env)
  try {
    ctrl.hold = true; env.clearCalls()
    const feed = el(pane, '[data-board-feed]')
    await scrollFeed(pane, feed.scrollHeight - feed.clientHeight)
    await click(button(el(pane, '[data-board-earlier]'), 'Load earlier'))
    assert.deepEqual([messagesCalls(env).length, ctrl.heldCount(), el(pane, '[data-board-earlier]').getAttribute('data-state')], [1, 1, 'loading'])
    await fn({ env, pane, ctrl })
  } finally { ctrl.restore(); await ctrl.releaseAll() }
}

async function withCenteredScrollIntoView(fn) {
  const proto = HTMLElement.prototype; const orig = proto.scrollIntoView; const calls = []
  proto.scrollIntoView = function scrollIntoView(opts) {
    if (opts?.block !== 'center') return orig.call(this, opts)
    const feed = this.closest?.('[data-board-feed]')
    if (!feed) return
    const rect = this.getBoundingClientRect()
    const y = feed.scrollTop + rect.top - feed.getBoundingClientRect().top
    feed.scrollTop = Math.max(0, y - (feed.clientHeight - rect.height) / 2)
    feed.dispatchEvent(new Event('scroll'))
    const r = this.getBoundingClientRect(); const f = feed.getBoundingClientRect()
    calls.push({ seq: Number(this.getAttribute('data-seq')), offset: r.top - f.top, bottom: r.bottom - f.top, scrollTop: feed.scrollTop })
  }
  try { return await fn(() => calls.at(-1) ?? null, () => calls) } finally { proto.scrollIntoView = orig }
}

test('jumping to an earlier post holds its centered offset after newly mounted long posts above it fold', async () => {
  const longSeqs = new Set([100, 120])
  const posts = makePosts(401, (seq) => (seq === 401 ? { author: 'coordinator', text: 'see #143' } : longSeqs.has(seq) ? { author: 'impl-1', text: longLines(seq, 20) } : null))
  const { pane } = await openBoard(posts)
  await click(el(pane, '[data-board-filter-toggle]'))
  await click(el(pane, '[data-board-resume-history]'))
  assert.equal(absent(pane, '[data-seq="143"]'), true, '#143 starts outside the [202..401] window')

  fakeFeedLayout({ clientHeight: 340, clientWidth: 360, lineHeight: 20, bodyHeight: (_el, { seq }) => (longSeqs.has(seq) ? 400 : 40), fast: true })
  await withCenteredScrollIntoView(async (lastCentered) => {
    await click(button(el(pane, '[data-seq="401"]'), '#143'))
    const centered = lastCentered()
    assert.equal(centered?.seq, 143, 'scrollIntoView centered #143')
    assert.deepEqual([foldedState(pane, 100), foldedState(pane, 120)], ['true', 'true'], 'long posts above #143 folded')
    assert.equal(el(pane, '[data-seq="143"]').getAttribute('data-focused'), 'true', '#143 stays focused')
    const settled = offsetInFeed(pane, 143)
    assert.ok(settled >= 0 && settled < 340, `expected #143 in [0, 340), got ${settled} (centered at ${centered.offset})`)
    assert.ok(Math.abs(settled - centered.offset) <= 2, `expected #143 within 2 px of ${centered.offset}, got ${settled}`)
  })
})

test('keyboard jump restores focus without scrolling only when the window move unmounts the source button', async () => {
  const posts = makePosts(401, (seq) => (seq === 401 ? { author: 'coordinator', text: 'see #143 and #350' } : null))
  const { pane, feed } = await openBoard(posts)
  await click(el(pane, '[data-board-filter-toggle]'))
  await click(el(pane, '[data-board-resume-history]'))
  fakeFeedLayout({ clientHeight: 340, postHeight: 80, fast: true })

  await withCenteredScrollIntoView(async (lastCentered) => {
    const inWinBtn = button(el(pane, '[data-seq="401"]'), '#350')
    inWinBtn.focus()
    assert.equal(document.activeElement === inWinBtn, true, 'precondition: #350 chip is focused')
    await click(inWinBtn)
    assert.deepEqual([el(pane, '[data-seq="350"]').getAttribute('data-focused'), document.activeElement?.tagName, document.activeElement?.getAttribute('data-seq')], ['true', 'ARTICLE', '350'])

    const outWinBtn = button(el(pane, '[data-seq="401"]'), '#143')
    outWinBtn.focus()
    assert.equal(document.activeElement === outWinBtn, true, 'precondition: #143 chip is focused')
    const origFocus = HTMLElement.prototype.focus
    let focusOpts = null
    HTMLElement.prototype.focus = function focus(opts) { if (this.closest?.('[data-seq="143"]')) focusOpts = opts ?? null; return origFocus.call(this, opts) }
    try { await click(outWinBtn) } finally { HTMLElement.prototype.focus = origFocus }
    assert.equal(absent(pane, '[data-seq="401"]'), true, 'source row #401 unmounted')
    const targetPost = el(pane, '[data-seq="143"]')
    const active = document.activeElement
    const activeTag = active?.tagName ?? ''
    assert.equal(active !== document.body && activeTag !== 'BODY', true, `focus must not fall to body (got ${activeTag})`)
    assert.equal(targetPost.contains(active), true, 'focus moved to target post #143 or inside it')
    assert.equal(focusOpts?.preventScroll, true, 'focus restoration passes preventScroll: true')
    const centered = lastCentered()
    assert.deepEqual([centered?.seq, feed.scrollTop, offsetInFeed(pane, 143)], [143, centered.scrollTop, centered.offset])
  })
})

test('a late Load earlier answer after Jump to latest keeps the latest window, hides the pill, and counts loaded posts', () =>
  withHeldEarlier(async ({ pane, ctrl }) => {
    await click(el(pane, '[data-jump-latest]'))
    let seqs = shownSeqs(pane)
    assert.deepEqual([seqs.length, seqs[0], seqs.at(-1), absent(pane, '[data-jump-latest]')], [200, 400, 201, true])
    const offsetBefore = offsetInFeed(pane, 400)
    ctrl.hold = false
    await ctrl.releaseAll()
    seqs = shownSeqs(pane)
    const offsetAfter = absent(pane, '[data-seq="400"]') ? 'unmounted' : offsetInFeed(pane, 400)
    assert.deepEqual([seqs.length, seqs[0], seqs.at(-1)], [200, 400, 201], `mounted [${seqs[0]}..${seqs.at(-1)}], #400 offset ${offsetBefore} -> ${offsetAfter}`)
    assert.equal(offsetInFeed(pane, 400), offsetBefore, 'newest post #400 stayed at its pre-answer offset')
    assert.equal(absent(pane, '[data-jump-latest]'), true, 'Jump to latest pill stays absent')
    assert.equal(textOf(el(pane, '[data-board-earlier-count]')), 'the rest is not loaded')
  }))

test('a second Load earlier activation after Jump to latest while pending sends no second request and keeps latest on release', () =>
  withHeldEarlier(async ({ env, pane, ctrl }) => {
    await click(el(pane, '[data-jump-latest]'))
    const offsetBefore = offsetInFeed(pane, 400)
    await click(button(el(pane, '[data-board-earlier]'), 'Load earlier'))
    let seqs = shownSeqs(pane)
    assert.deepEqual([messagesCalls(env).length, ctrl.heldCount(), seqs.length, seqs[0], seqs.at(-1), absent(pane, '[data-jump-latest]')], [1, 1, 200, 400, 201, true])
    ctrl.hold = false
    await ctrl.releaseAll()
    seqs = shownSeqs(pane)
    assert.deepEqual([messagesCalls(env).length, seqs.length, seqs[0], seqs.at(-1)], [1, 200, 400, 201])
    assert.equal(offsetInFeed(pane, 400), offsetBefore, 'newest post #400 kept its pre-answer offset')
    assert.equal(absent(pane, '[data-jump-latest]'), true, 'Jump to latest pill stays absent')
    assert.equal(el(pane, '[data-board-earlier]').getAttribute('data-state'), 'idle')
    assert.equal(textOf(el(pane, '[data-board-earlier-count]')), 'the rest is not loaded')
  }))

test('jumping to a tall post whose own body folds keeps the folded target centered inside the viewport', async () => {
  const posts = makePosts(401, (seq) => (seq === 401 ? { author: 'coordinator', text: 'see #153' } : seq === 100 ? { author: 'impl-1', text: longLines(100, 20) } : seq === 153 ? { author: 'impl-1', text: longLines(153, 45) } : null))
  const { pane } = await openBoard(posts)
  await click(el(pane, '[data-board-filter-toggle]'))
  await click(el(pane, '[data-board-resume-history]'))
  assert.equal(absent(pane, '[data-seq="153"]'), true, '#153 starts outside the [202..401] window')
  fakeFeedLayout({ clientHeight: 340, clientWidth: 360, lineHeight: 20, bodyHeight: (_el, { seq }) => (seq === 153 ? 860 : seq === 100 ? 400 : 40), fast: true })
  await withCenteredScrollIntoView(async (_lastCentered, centeredCalls) => {
    await click(button(el(pane, '[data-seq="401"]'), '#153'))
    const first = centeredCalls()[0]
    assert.equal(first?.seq, 153, 'scrollIntoView centered #153')
    assert.deepEqual([foldedState(pane, 100), foldedState(pane, 153)], ['true', 'true'], '#100 and #153 both folded')
    assert.equal(el(pane, '[data-seq="153"]').getAttribute('data-focused'), 'true', '#153 stays focused')
    const rect = el(pane, '[data-seq="153"]').getBoundingClientRect()
    const feedRect = el(pane, '[data-board-feed]').getBoundingClientRect()
    const [top, bottom] = [rect.top - feedRect.top, rect.bottom - feedRect.top]
    const info = `settled [${top}, ${bottom}] (initial centered [${first.offset}, ${first.bottom}], calls=${centeredCalls().length})`
    assert.ok(top >= 0 && bottom <= 340, `expected #153 inside [0, 340], got ${info}`)
    assert.ok(Math.abs(top - 100) <= 2, `expected #153 top within 2 px of 100, got ${info}`)
  })
})

test('a failed Load earlier page after Jump to latest keeps failed state and Retry without moving the latest window', () =>
  withHeldEarlier(async ({ env, pane, ctrl }) => {
    await click(el(pane, '[data-jump-latest]'))
    let seqs = shownSeqs(pane)
    assert.deepEqual([seqs.length, seqs[0], seqs.at(-1), absent(pane, '[data-jump-latest]')], [200, 400, 201, true])
    const offsetBefore = offsetInFeed(pane, 400)
    await ctrl.rejectAll(dbUnavailable())
    const earlier = el(pane, '[data-board-earlier]')
    const btnLabel = textOf(el(earlier, 'button'))
    assert.equal(earlier.getAttribute('data-state'), 'failed', `expected data-state="failed", got "${earlier.getAttribute('data-state')}" (button="${btnLabel}")`)
    assert.equal(btnLabel, 'Earlier posts could not be loaded. Retry')
    assert.equal(hasButton(pane, 'Load earlier'), false)
    assert.equal(textOf(el(earlier, '[role="status"]')), 'Earlier posts could not be loaded.')
    seqs = shownSeqs(pane)
    assert.deepEqual([seqs.length, seqs[0], seqs.at(-1), offsetInFeed(pane, 400), absent(pane, '[data-jump-latest]')], [200, 400, 201, offsetBefore, true])
    ctrl.restore()
    env.clearCalls()
    await click(button(el(pane, '[data-board-earlier]'), 'Retry'))
    seqs = shownSeqs(pane)
    assert.deepEqual(messagesCalls(env), ['/swarms/sw1/messages?before_seq=201&limit=100'])
    assert.deepEqual([el(pane, '[data-board-earlier]').getAttribute('data-state'), textOf(el(pane, '[data-board-earlier] button')), seqs.length, seqs[0], seqs.at(-1)], ['idle', 'Load earlier · up to 100 posts', 200, 300, 101])
  }))
