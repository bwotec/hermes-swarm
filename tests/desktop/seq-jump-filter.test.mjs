// #seq jump filtering: filter keep/clear+Back to filter, cancel on scope/tab/Swarm change, eviction focus.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import { absent, button, click, memberRow, textOf, type } from './harness.mjs'
import { scopeBarCleared, setScopeFrom } from './board-scope.mjs'
import {
  ROSTER, activeInfo, assertLanded, assertNotice, holdMessages, jumpNotice, makePosts, messagesCalls, openBoard, req, shownSeqs, teardown,
} from './seq-jump.mjs'

afterEach(teardown)

test('jump keeps scope and search when target is visible, and clears with Back to filter when hidden', async () => {
  const posts = makePosts(10, (seq) => {
    if (seq === 2) return { author: 'impl-1', text: 'alpha target' }
    if (seq === 3) return { author: 'coordinator', text: 'beta hidden' }
    if (seq === 10) return { author: 'impl-1', text: 'alpha see #2 and #3' }
    return { author: 'coordinator', text: `other ${seq}` }
  })
  const { pane } = await openBoard({ posts })
  await click(req(pane, '[data-board-filter-toggle]'))
  await setScopeFrom(pane, 'impl-1')
  await type(req(pane, '[data-board-search]'), 'alpha')
  const scopeBefore = textOf(req(pane, '[data-board-scope-bar]'))

  // Visible under filter: scope bar and search stay.
  await click(req(pane, '[data-seq="10"] [data-seq-ref="2"]'))
  assertLanded(pane, 2, 'visible target #2')
  assert.equal(textOf(req(pane, '[data-board-scope-bar]')), scopeBefore, 'scope bar kept')
  assert.equal(req(pane, '[data-board-search]').value, 'alpha', 'search kept')
  assert.equal(jumpNotice(pane).present, false, 'no notice when visible under filter')

  // Hidden by filter: filter clears, notice + Back to filter restores exact scope bar and search and focuses bar.
  await click(req(pane, '[data-seq="10"] [data-seq-ref="3"]'))
  assertLanded(pane, 3, 'hidden target #3')
  assert.equal(scopeBarCleared(pane), true, 'scope bar cleared')
  assert.equal(req(pane, '[data-board-search]').value, '', 'search cleared')
  assertNotice(pane, 'Filter cleared to show #3.', 'Back to filter')

  await click(req(pane, '[data-board-jump-notice] [data-board-jump-action]'))
  assert.equal(jumpNotice(pane).present, false, 'notice gone after Back to filter')
  assert.equal(textOf(req(pane, '[data-board-scope-bar]')), scopeBefore, 'scope bar restored identically')
  assert.equal(req(pane, '[data-board-search]').value, 'alpha', 'search restored identically')
  assert.equal(activeInfo(pane).scopeBar, true, 'focus moved to scope bar')

  // Search-only Back to filter focuses the search field.
  await click(req(pane, '[data-board-scope-clear]'))
  await type(req(pane, '[data-board-search]'), 'alpha')
  await click(req(pane, '[data-seq="10"] [data-seq-ref="3"]'))
  assert.equal(jumpNotice(pane).actionText, 'Back to filter')
  await click(req(pane, '[data-board-jump-notice] [data-board-jump-action]'))
  assert.equal(req(pane, '[data-board-search]').value, 'alpha', 'search-only restored')
  assert.equal(activeInfo(pane).search, true, 'search-only Back to filter focuses search input')
})

test('scope change during a held jump (chip, search, Posts) cancels landing and keeps the new scope newest posts', async () => {
  const posts = makePosts(230, (seq) => {
    if (seq === 230) return { author: 'verifier', text: 'post 230 see #3' }
    if (seq === 3) return { author: 'verifier', text: 'post 3 old' }
    return { author: seq > 5 ? 'verifier' : 'coordinator', text: `post ${seq}` }
  })

  const runCancel = async (label, actDuringHold) => {
    const { env, pane } = await openBoard({ posts })
    const ctrl = holdMessages(env)
    await click(req(pane, '[data-seq="230"] [data-seq-ref="3"]'))
    assert.equal(ctrl.count(), 1, `${label}: jump page held`)
    await actDuringHold(pane)
    ctrl.hold = false
    await ctrl.releaseAll()
    assert.equal(absent(pane, '[data-focused="true"]'), true, `${label}: cancelled jump never focuses`)
    assert.equal(absent(pane, '[data-seq="3"]'), true, `${label}: window stays on newest posts, not #3`)
    assert.equal(shownSeqs(pane).at(-1), 230, `${label}: newest matching post #230 shown`)
    assert.equal(jumpNotice(pane).present, false, `${label}: no notice`)
    await teardown()
  }

  await runCancel('chip', async (pane) => {
    await click(req(pane, '[data-board-filter-toggle]'))
    await click(req(pane, '[data-member-chip="verifier"]'))
  })
  await runCancel('search', async (pane) => {
    await type(req(pane, '[data-board-search]'), 'post')
  })
  await runCancel('Posts', async (pane) => {
    await click(req(pane, '[data-tab="members"]'))
    await click(button(memberRow(pane, 'verifier'), 'Posts'))
  })
})

test('tab switch and Swarm switch during a held jump cancel it without landing, further paging, or switching tabs back', async () => {
  const posts = makePosts(330, (seq) => (seq === 330 ? { author: 'coordinator', text: 'see #3' } : null))

  // Tab switch
  {
    const { env, pane } = await openBoard({ posts })
    const ctrl = holdMessages(env)
    await click(req(pane, '[data-seq="330"] [data-seq-ref="3"]'))
    assert.equal(ctrl.count(), 1, 'tab switch: first page held')
    await click(req(pane, '[data-tab="overview"]'))
    env.clearCalls()
    ctrl.hold = false
    await ctrl.releaseAll()
    assert.deepEqual(messagesCalls(env), [], 'tab switch stopped further jump paging')
    assert.equal(req(pane, '[data-tab="overview"]').getAttribute('aria-selected'), 'true', 'stays on Overview')
    await click(req(pane, '[data-tab="board"]'))
    assert.equal(absent(pane, '[data-focused="true"]'), true, 'cancelled jump did not land')
    assert.equal(jumpNotice(pane).present, false, 'no stale jump notice')
    await teardown()
  }

  // Swarm switch
  {
    const swarms = [
      { id: 'sw1', title: 'Alpha', members: ROSTER, posts },
      { id: 'sw2', title: 'Beta', members: ROSTER, posts: makePosts(3) },
    ]
    const { env, pane } = await openBoard({}, { swarms, title: /Alpha/ })
    const ctrl = holdMessages(env)
    await click(req(pane, '[data-seq="330"] [data-seq-ref="3"]'))
    assert.equal(ctrl.count(), 1, 'Swarm switch: first page held')
    await click(button(pane, 'Swarms'))
    await click(button(pane, /Beta/))
    await env.tick()
    env.clearCalls()
    ctrl.hold = false
    await ctrl.releaseAll()
    assert.deepEqual(messagesCalls(env), [], 'Swarm switch stopped further jump paging')
    assert.equal(req(pane, '[data-tab="overview"]').getAttribute('aria-selected'), 'true', 'stays on Beta Overview')
    await click(req(pane, '[data-tab="board"]'))
    assert.deepEqual(shownSeqs(pane), [1, 2, 3], 'Beta Board intact')
    assert.equal(absent(pane, '[data-focused="true"]'), true, 'no cross-Swarm landing')
    assert.equal(jumpNotice(pane).present, false, 'no cross-Swarm notice')
  }
})

test('after an unresolved jump, an arrival that evicts the focused row moves focus into the feed', async () => {
  const posts = makePosts(201, (seq) => (seq === 2 ? { author: 'impl-1', text: 'see #999' } : null))
  const { env, pane } = await openBoard({ posts }, { layout: { clientHeight: 300, postHeight: 100, fast: true } })
  const chip = req(pane, '[data-seq="2"] [data-seq-ref="999"]')
  chip.focus()
  await click(chip)

  env.backend.addPost('sw1', { author: 'verifier', text: 'arrival 202' })
  await env.tick()
  assert.equal(absent(pane, '[data-seq="2"]'), true, 'arrival evicted post #2')
  const active = activeInfo(pane)
  assert.notEqual(active.tag, 'BODY', 'focus did not fall to BODY')
  assert.equal(active.inFeed, true, 'focus moved into [data-board-feed]')
  assertNotice(pane, 'Post #999 is not on this Board.', null)
})
