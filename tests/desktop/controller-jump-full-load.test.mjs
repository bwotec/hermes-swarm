// Pending #seq jump must land when Keep loading (loadFullHistory)
// brings its target, and must resume its remaining budget without skipping or duplicating pages.
// Never pass a DOM node as actual or expected in any assertion.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import { act, buttons, click, settle, textOf } from './harness.mjs'
import {
  assertLanded,
  assertNotice,
  beforeSeqs,
  holdMessages,
  httpErr,
  jumpNotice,
  makePosts,
  messagesCalls,
  onTeardown,
  openBoard,
  req,
  teardown,
} from './seq-jump.mjs'

afterEach(teardown)

const controllerOf = (env) => env.contribution('statusBar.right').render().props.value
const retryCount = (pane) => buttons(pane).filter((b) => /\bRetry$/.test(textOf(b))).length
const focusedSeqOf = (pane) =>
  pane.querySelector('[data-board-feed] article[data-focused="true"]')?.getAttribute('data-seq') ?? null

function summarize(env, pane) {
  const app = controllerOf(env)
  const state = app.store.get()
  const seqs = beforeSeqs(env)
  return {
    totalGets: seqs.length,
    distinctCursors: new Set(seqs).size,
    complete: Boolean(state.history?.complete),
    has10: (state.history?.messages ?? []).some((m) => m.seq === 10),
    jumpStatus: state.jump?.status ?? null,
    noticePresent: jumpNotice(pane).present,
    focusedSeq: focusedSeqOf(pane),
    ranges: state.history?.ranges ?? null,
  }
}

async function runRed(postCount) {
  const posts = makePosts(postCount, (seq) => (seq === postCount ? { author: 'coordinator', text: 'see #10' } : null))
  const { env, pane } = await openBoard({ posts })
  const ctrl = holdMessages(env)
  env.clearCalls()

  await click(req(pane, '[data-board-filter-toggle]'))
  await click(req(pane, '[data-seq-ref="10"]'))
  await ctrl.releaseNext()
  await click(req(pane, '[data-board-resume-history]'))
  ctrl.hold = false
  await ctrl.releaseAll()
  await env.tick()

  return { env, pane, summary: summarize(env, pane) }
}

async function runSteady(postCount, resumeAtRequest = 14) {
  const posts = makePosts(postCount, (seq) => (seq === postCount ? { author: 'coordinator', text: 'see #10' } : null))
  const { env, pane } = await openBoard({ posts })
  await click(req(pane, '[data-board-filter-toggle]'))
  env.clearCalls()

  const orig = env.backend.handle.bind(env.backend)
  let msgReqCount = 0
  let inFlight = 0
  let onTargetReq = null
  const targetReqArrived = new Promise((resolve) => {
    onTargetReq = resolve
  })
  let releaseTargetReq = null
  const targetReqGate = new Promise((resolve) => {
    releaseTargetReq = resolve
  })

  env.backend.handle = (p, opts) => {
    if (p.includes('/messages')) {
      const n = ++msgReqCount
      const answer = orig(p, opts)
      inFlight += 1
      return (async () => {
        try {
          if (n === resumeAtRequest) {
            onTargetReq()
            await targetReqGate
          }
          await new Promise((r) => setTimeout(r, 5))
          return answer
        } finally {
          inFlight -= 1
        }
      })()
    }
    return orig(p, opts)
  }
  onTeardown(() => {
    releaseTargetReq?.()
    env.backend.handle = orig
  })

  await click(req(pane, '[data-seq-ref="10"]'))
  await act(async () => {
    await targetReqArrived
  })
  await click(req(pane, '[data-board-resume-history]'))
  releaseTargetReq()

  await act(async () => {
    const deadline = Date.now() + 30_000
    let quiet = 0
    let prevCount = -1
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 15))
      const cur = messagesCalls(env).length
      if (inFlight === 0 && cur === prevCount) {
        quiet += 1
        if (quiet >= 3) break
      } else {
        quiet = 0
        prevCount = cur
      }
    }
  })
  await settle()
  await env.tick()

  return { env, pane, summary: summarize(env, pane) }
}

// -- 1. Reviewer's `red` sequence (held page 2 when Keep loading is clicked) ------------------

test('1. red sequence: Jump first then Keep loading on page 2 lands on #10 with all distinct pages and zero duplicate GETs', async (t) => {
  for (const [postCount, expectedPages] of [
    [5250, 51],
    [7000, 68],
  ]) {
    await t.test(`${postCount} posts (${expectedPages} distinct pages)`, async () => {
      try {
        const { pane, summary } = await runRed(postCount)
        assert.deepEqual(
          summary,
          {
            totalGets: expectedPages,
            distinctCursors: expectedPages,
            complete: true,
            has10: true,
            jumpStatus: 'landed',
            noticePresent: false,
            focusedSeq: '10',
            ranges: [[0, postCount]],
          },
          `red (${postCount}): Keep loading after jump lands on #10 with ${expectedPages} unique page fetches`,
        )
        assertLanded(pane, 10, `red (${postCount})`)
        assert.equal(jumpNotice(pane).present, false, `red (${postCount}): no jump notice after landing`)
      } finally {
        await teardown()
      }
    })
  }
})

// -- 2. Reviewer's `steady` sequence (async pacing, Keep loading around request 14) -----------

test('2. steady sequence: async per-page pacing with Keep loading at request 14 lands on #10 with zero skipped or duplicate pages', async (t) => {
  for (const [postCount, expectedPages] of [
    [5250, 51],
    [7000, 68],
  ]) {
    await t.test(`${postCount} posts (${expectedPages} distinct pages)`, async () => {
      try {
        const { pane, summary } = await runSteady(postCount, 14)
        assert.deepEqual(
          summary,
          {
            totalGets: expectedPages,
            distinctCursors: expectedPages,
            complete: true,
            has10: true,
            jumpStatus: 'landed',
            noticePresent: false,
            focusedSeq: '10',
            ranges: [[0, postCount]],
          },
          `steady (${postCount}): Keep loading at request 14 lands on #10 with ${expectedPages} unique page fetches`,
        )
        assertLanded(pane, 10, `steady (${postCount})`)
        assert.equal(jumpNotice(pane).present, false, `steady (${postCount}): no jump notice after landing`)
      } finally {
        await teardown()
      }
    })
  }
})

// -- 3. Order, solo-budget, and A18 error guards ----------------------------------------------

test('3. guards: Keep loading before jump, solo jump budget, and full-loader page 3 failure (A18)', async (t) => {
  await t.test('Keep loading BEFORE #10 at 5,250 posts lands on #10 with 51 unique cursors', async () => {
    try {
      const posts = makePosts(5250, (seq) => (seq === 5250 ? { author: 'coordinator', text: 'see #10' } : null))
      const { env, pane } = await openBoard({ posts })
      const ctrl = holdMessages(env)
      env.clearCalls()

      await click(req(pane, '[data-board-filter-toggle]'))
      await click(req(pane, '[data-board-resume-history]'))
      await click(req(pane, '[data-seq-ref="10"]'))
      ctrl.hold = false
      await ctrl.releaseAll()
      await env.tick()

      assert.deepEqual(
        summarize(env, pane),
        {
          totalGets: 51,
          distinctCursors: 51,
          complete: true,
          has10: true,
          jumpStatus: 'landed',
          noticePresent: false,
          focusedSeq: '10',
          ranges: [[0, 5250]],
        },
        'Keep loading before #10 lands cleanly with 51 unique page fetches',
      )
      assertLanded(pane, 10, 'Keep loading before #10')
      assert.equal(jumpNotice(pane).present, false)
    } finally {
      await teardown()
    }
  })

  await t.test('#10 alone at 5,250 posts still stops at 50 pages with budget notice and ranges [[51, 5250]]', async () => {
    try {
      const posts = makePosts(5250, (seq) => (seq === 5250 ? { author: 'coordinator', text: 'see #10' } : null))
      const { env, pane } = await openBoard({ posts })
      env.clearCalls()

      await click(req(pane, '[data-seq="5250"] [data-seq-ref="10"]'))
      const app = controllerOf(env)
      const seqs = beforeSeqs(env)
      assert.deepEqual(
        {
          totalGets: seqs.length,
          distinctCursors: new Set(seqs).size,
          complete: Boolean(app.store.get().history?.complete),
          jumpStatus: app.store.get().jump?.status ?? null,
          ranges: app.store.get().history?.ranges ?? null,
        },
        {
          totalGets: 50,
          distinctCursors: 50,
          complete: false,
          jumpStatus: 'budget',
          ranges: [[51, 5250]],
        },
        'solo #10 jump stops at 50-page budget without Keep loading',
      )
      assertNotice(pane, 'Stopped after 5000 earlier posts without reaching #10.', 'Retry')
    } finally {
      await teardown()
    }
  })

  await t.test('Jump first, then Keep loading, where full-loader page 3 fails with 503 ends jump failed with canRetry: false (A18)', async () => {
    try {
      const posts = makePosts(450, (seq) => (seq === 450 ? { author: 'coordinator', text: 'see #10' } : null))
      const { env, pane } = await openBoard({ posts })
      const app = controllerOf(env)
      const ctrl = holdMessages(env)
      env.clearCalls()

      await click(req(pane, '[data-board-filter-toggle]'))
      await click(req(pane, '[data-seq-ref="10"]'))
      assert.deepEqual(beforeSeqs(env), [251], 'page 1 held at before_seq=251')

      await ctrl.releaseNext()
      assert.deepEqual(beforeSeqs(env), [251, 151], 'page 2 held at before_seq=151')

      await click(req(pane, '[data-board-resume-history]'))
      assert.deepEqual(beforeSeqs(env), [251, 151], 'Keep loading coalesces onto in-flight page 2')

      await ctrl.releaseNext()
      assert.deepEqual(
        { seqs: beforeSeqs(env), held: ctrl.count() },
        { seqs: [251, 151, 51], held: 1 },
        'page 3 (before_seq=51) is now in flight under full loader',
      )

      await ctrl.rejectAll(httpErr(503, 'db_unavailable', 'down'))
      const state = app.store.get()
      assert.deepEqual(
        {
          seqs: beforeSeqs(env),
          jumpStatus: state.jump?.status ?? null,
          canRetry: state.jump?.canRetry ?? null,
          historyLoading: Boolean(state.history?.loading),
          historyStopped: state.history?.stopped ?? null,
          earlierState: req(pane, '[data-board-earlier]').getAttribute('data-state'),
          retryButtons: retryCount(pane),
          resumeVisible: pane.querySelector('[data-board-resume-history]') !== null,
        },
        {
          seqs: [251, 151, 51],
          jumpStatus: 'failed',
          canRetry: false,
          historyLoading: false,
          historyStopped: 'error',
          earlierState: 'failed',
          retryButtons: 1,
          resumeVisible: true,
        },
        'page 3 503 ends pending jump with failed (canRetry: false) and keeps exactly one Retry button on the Board (A18)',
      )
      assertNotice(pane, 'Could not load post #10.', null, 'A18: jump notice has no Retry button on shared full-loader failure')
    } finally {
      await teardown()
    }
  })
})
