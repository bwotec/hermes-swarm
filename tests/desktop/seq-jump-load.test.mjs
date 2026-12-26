// #seq jump loading: loaded history first, paging, in-flight sharing, replacement, same resolver, one owner, budget.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import { absent, button, buttons, click, member, memberRow, textOf, type } from './harness.mjs'
import { scopeBarCleared } from './board-scope.mjs'
import {
  assertLanded, assertNotice, beforeSeqs, holdMessages, httpErr, jumpNotice, makePosts, messagesCalls, openBoard, req, teardown,
} from './seq-jump.mjs'

afterEach(teardown)

const retryCount = (pane) => buttons(pane).filter((b) => /\bRetry$/.test(textOf(b))).length

test('loaded history costs 0 requests (#12 of 500), while unloaded older posts page with decreasing before_seq and limit=100', async () => {
  const members500 = [member('coordinator', { role: 'coordinator' }), member('impl-1', { last_post_seq: 12 })]
  const posts500 = makePosts(500, (seq) => (seq === 500 ? { author: 'coordinator', text: 'see #12' } : null))
  const first = await openBoard({ members: members500, posts: posts500 })
  const search = req(first.pane, '[data-board-search]')
  await type(search, 'see #12')
  await type(search, '')
  await click(req(first.pane, '[data-tab="members"]'))
  first.env.clearCalls()
  await click(req(memberRow(first.pane, 'impl-1'), '[data-member-control="last-post"]'))
  assert.deepEqual(messagesCalls(first.env), [], '#12 of 500 already loaded sends 0 requests')
  assertLanded(first.pane, 12, '#12 loaded')
  await teardown()

  const posts230 = makePosts(230, (seq) => (seq === 230 ? { author: 'coordinator', text: 'see #3' } : null))
  const { env, pane } = await openBoard({ posts: posts230 })
  env.clearCalls()
  await click(req(pane, '[data-seq="230"] [data-seq-ref="3"]'))
  assert.deepEqual(beforeSeqs(env), [31], '230 posts: exact before_seq=31')
  assert.equal(messagesCalls(env).every((p) => p.includes('limit=100')), true, '230 posts: limit=100')
  assertLanded(pane, 3, '#3 of 230')
})

test('jump while loadFullHistory runs requests no before_seq twice and lands when the page arrives', async () => {
  const posts = makePosts(350, (seq) =>
    seq === 350 ? { author: 'coordinator', text: 'needle see #100' } : seq === 100 ? { author: 'impl-1', text: 'needle target' } : null,
  )
  const { env, pane } = await openBoard({ posts })
  const ctrl = holdMessages(env)
  env.clearCalls()
  await type(req(pane, '[data-board-search]'), 'needle')
  assert.deepEqual(beforeSeqs(env), [151], 'loadFullHistory started before_seq=151')

  await click(req(pane, '[data-seq="350"] [data-seq-ref="100"]'))
  assert.deepEqual(beforeSeqs(env), [151], 'jump did not request before_seq=151 twice')
  await ctrl.releaseNext()
  assertLanded(pane, 100, '#100 landed when held full-history page arrived')
  const seqs = beforeSeqs(env)
  assert.equal(new Set(seqs).size, seqs.length, `no duplicate before_seq: ${seqs.join(',')}`)
})

test('a second jump inside the first round trip replaces the target and the first late page lands nothing (A17)', async () => {
  const posts = makePosts(450, (seq) => (seq === 450 ? { author: 'coordinator', text: 'see #180 #200 #10 #350' } : null))
  const { env, pane } = await openBoard({ posts })
  const ctrl = holdMessages(env)

  await click(req(pane, '[data-seq="450"] [data-seq-ref="180"]'))
  assert.equal(ctrl.count(), 1, 'first jump held on before_seq=251')
  await click(req(pane, '[data-seq="450"] [data-seq-ref="200"]'))
  await ctrl.releaseAll()
  assertLanded(pane, 200, 'second unloaded jump #200 replaced #180')
  assert.equal(pane.querySelector('[data-seq="180"]')?.getAttribute('data-focused') ?? null, null, '#180 never focused')

  await click(req(pane, '[data-jump-latest]'))
  await click(req(pane, '[data-seq="450"] [data-seq-ref="10"]'))
  assert.equal(ctrl.count(), 1, 'jump to #10 held on before_seq=151')
  await click(req(pane, '[data-seq="450"] [data-seq-ref="350"]'))
  assertLanded(pane, 350, 'loaded second jump #350 landed immediately')
  await ctrl.releaseAll()
  assertLanded(pane, 350, 'late page for #10 did not replace #350')
  assert.equal(absent(pane, '[data-seq="10"][data-focused="true"]'), true, '#10 never focused')
})

test('a held jump to an unloaded post hidden by active scope runs the same resolver and clears filter with notice', async () => {
  const posts = makePosts(300, (seq) =>
    seq === 300 ? { author: 'impl-1', text: '@all see #50' } : seq === 50 ? { author: 'coordinator', text: 'hidden target' } : null,
  )
  const { env, pane } = await openBoard({ posts })
  env.backend.failNext = httpErr(503, 'db_unavailable')
  await click(req(pane, '[data-board-filter-toggle]'))
  await click(req(pane, '[data-board-category="broadcast"]'))

  const ctrl = holdMessages(env)
  await click(req(pane, '[data-seq="300"] [data-seq-ref="50"]'))
  assert.deepEqual(ctrl.seqs(), [101], 'jump holds before_seq=101')
  assert.equal(absent(pane, '[data-seq="50"]'), true, '#50 not mounted before release')

  await ctrl.releaseAll()
  assertLanded(pane, 50, '#50 landed after clearing hiding scope')
  assert.equal(scopeBarCleared(pane), true, 'hiding scope cleared')
  assertNotice(pane, 'Filter cleared to show #50.', 'Back to filter')
})

test('one owner per page (A18): jump shares held Load earlier, keeps one Retry on either failure', async () => {
  const posts = makePosts(400, (seq) =>
    seq === 400 ? { author: 'coordinator', text: 'see #150' } : seq === 150 ? { author: 'coordinator', text: 'see #50' } : null,
  )
  const { env, pane } = await openBoard({ posts })
  const ctrl = holdMessages(env)

  // A: held Load earlier (before_seq=201) succeeds -> no duplicate before_seq, jump to #150 lands.
  env.clearCalls()
  await click(button(req(pane, '[data-board-earlier]'), 'Load earlier'))
  await click(req(pane, '[data-seq="400"] [data-seq-ref="150"]'))
  assert.deepEqual(beforeSeqs(env), [201], 'jump shares held Load earlier page')
  await ctrl.releaseAll()
  assertLanded(pane, 150, '#150 landed from shared Load earlier page')

  // C: jump own page (before_seq=101) fails -> ONLY Retry is on the jump notice, Load earlier stays idle.
  ctrl.hold = false
  env.backend.failNext = httpErr(503, 'db_unavailable')
  await click(req(pane, '[data-seq="150"] [data-seq-ref="50"]'))
  assert.notEqual(req(pane, '[data-board-earlier]').getAttribute('data-state'), 'failed')
  assertNotice(pane, 'Could not load post #50.', 'Retry', 'jump own failure')
  assert.equal(retryCount(pane), 1, 'only the jump notice offers Retry')

  // B: held Load earlier (before_seq=101) fails -> ONE Retry (Load earlier row), jump notice has no button.
  ctrl.hold = true
  env.clearCalls()
  await click(button(req(pane, '[data-board-earlier]'), 'Load earlier'))
  await click(req(pane, '[data-seq="150"] [data-seq-ref="50"]'))
  assert.deepEqual(beforeSeqs(env), [101], 'jump shares held Load earlier before_seq=101')
  await ctrl.rejectAll(httpErr(503, 'db_unavailable'))
  assert.equal(req(pane, '[data-board-earlier]').getAttribute('data-state'), 'failed')
  assertNotice(pane, 'Could not load post #50.', null, 'shared Load earlier failure')
  assert.equal(retryCount(pane), 1, 'exactly one Retry button on the Board')
})

test('budget stops after 50 pages with board.jump.budget and Retry continues to land', async () => {
  const posts = makePosts(5250, (seq) => (seq === 5250 ? { author: 'coordinator', text: 'see #10' } : null))
  const { env, pane } = await openBoard({ posts })
  env.clearCalls()
  await click(req(pane, '[data-seq="5250"] [data-seq-ref="10"]'))

  const seqs = beforeSeqs(env)
  assert.equal(seqs.length, 50, 'stopped at 50-page budget')
  assert.equal(seqs.every((n, i) => i === 0 || n < seqs[i - 1]), true, 'before_seq strictly decreasing')
  assert.equal(messagesCalls(env).every((p) => p.includes('limit=100')), true, 'every budget page uses limit=100')
  assertNotice(pane, 'Stopped after 5000 earlier posts without reaching #10.', 'Retry')

  env.clearCalls()
  await click(req(pane, '[data-board-jump-notice] [data-board-jump-action]'))
  assert.deepEqual(beforeSeqs(env), [51], 'Retry continues from where budget stopped')
  assertLanded(pane, 10, '#10 landed after budget Retry')
  assert.equal(jumpNotice(pane).present, false, 'notice cleared after Retry lands')
})
