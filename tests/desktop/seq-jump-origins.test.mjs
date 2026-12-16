// Every #seq origin lands focused on article[data-seq], 0 requests when loaded, preview & Stall labels.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import { absent, click, member, memberRow, textOf, type } from './harness.mjs'
import { activeInfo, assertLanded, makePosts, messagesCalls, openSwarm, req, teardown } from './seq-jump.mjs'

afterEach(teardown)

function originFixture({ leadSeq = 6, withNoSeq = false } = {}) {
  const members = [
    member('coordinator', { role: 'coordinator', status: 'working', last_post_seq: leadSeq, last_post_preview: 'lead plan' }),
    member('impl-1', { status: 'working', last_post_seq: 4, last_post_preview: 'impl draft' }),
    member('verifier', { role: 'verifier', status: 'done', run_state: 'stopped', last_post_seq: 5, last_post_preview: 'verifier ok' }),
    member('attn-1', { status: 'needs_attention', run_state: 'stopped', reason: 'stopped_with_handoff', evidence_seq: 3, next_actor: 'coordinator' }),
    ...(withNoSeq ? [member('impl-2', { status: 'working', last_post_seq: null, last_post_preview: 'draft without seq' })] : []),
  ]
  const threads = [
    { title: 'Build', tasks: [{ title: 'Ship parser', owner: 'impl-1' }, { title: 'Check parser', owner: 'verifier' }] },
    ...(withNoSeq ? [{ title: 'Loose', tasks: [{ title: 'Unlinked work', owner: 'impl-2' }] }] : []),
  ]
  const posts = makePosts(10, (seq) => {
    if (seq === 7) return { author: 'verifier', text: '@impl-1 check #2' }
    if (seq === 10) return { author: 'coordinator', text: 'see #2 for draft', refs: [1, 2] }
    return null
  })
  const stall = { stalled: true, reason: 'no_activity', idle_seconds: 900, threshold_seconds: 600, last_activity_at: 1 }
  return { members, plan: { goal: 'Ship', threads }, posts, stall }
}

test('Board body chip, Replies to chip, Members Last post, and Replay caption stamp/body land focused on ARTICLE with 0 requests', async () => {
  const { env, pane } = await openSwarm(originFixture())

  await click(req(pane, '[data-tab="board"]'))
  for (const [label, targetSeq] of [['Board body #2', 2], ['Board Replies to #1', 1]]) {
    const chip = req(pane, `[data-seq="10"] [data-seq-ref="${targetSeq}"]`)
    chip.focus()
    env.clearCalls()
    await click(chip)
    assertLanded(pane, targetSeq, label)
    assert.equal(messagesCalls(env).length, 0, `${label}: 0 /messages requests`)
  }

  await click(req(pane, '[data-tab="members"]'))
  const lastPostBtn = req(memberRow(pane, 'impl-1'), '[data-member-control="last-post"]')
  lastPostBtn.focus()
  env.clearCalls()
  await click(lastPostBtn)
  assertLanded(pane, 4, 'Members Last post #4')
  assert.equal(messagesCalls(env).length, 0, 'Members Last post #4: 0 /messages requests')

  for (const [label, sel, targetSeq] of [
    ['Replay caption stamp #7', '[data-replay-caption-seq]', 7],
    ['Replay caption body #2', '[data-seq-ref="2"]', 2],
  ]) {
    await click(req(pane, '[data-tab="graph"]'))
    await click(req(pane, '[data-replay-control="back"]'))
    await type(req(pane, '[data-replay-slider]'), '7')
    const trigger = req(req(pane, '[data-replay-caption]'), sel)
    trigger.focus()
    env.clearCalls()
    await click(trigger)
    assertLanded(pane, targetSeq, label)
    assert.notEqual(activeInfo(pane).tag, 'SECTION', `${label}: active element is not caption SECTION`)
    assert.equal(messagesCalls(env).length, 0, `${label}: 0 /messages requests`)
  }
})

test('Overview attention line, task preview, thread now, Lead preview, and Stall pill land focused on ARTICLE with 0 requests', async () => {
  const { env, pane } = await openSwarm(originFixture())
  const origins = [
    ['Overview attention #3', '[data-attention-line="lead"][data-member="attn-1"] [data-attention-seq="3"]', 3],
    ['Overview task preview #4', '[data-overview-section="running"] [data-running-row] [data-preview-seq]', 4],
    ['Overview thread now #5', '[data-thread-card="thread-0"] [data-preview-seq]', 5],
    ['Overview Lead preview #6', '[data-team-lead] [data-preview-seq]', 6],
    ['Overview Stall pill #10', '[data-stall-pill]', 10],
  ]
  for (const [label, sel, targetSeq] of origins) {
    await click(req(pane, '[data-tab="overview"]'))
    const trigger = req(pane, sel)
    trigger.focus()
    env.clearCalls()
    await click(trigger)
    assertLanded(pane, targetSeq, label)
    assert.equal(messagesCalls(env).length, 0, `${label}: 0 /messages requests`)
  }
})

test('Overview preview links and Stall pill carry localized names in EN and pt-BR, and omit links without last_post_seq', async () => {
  const locales = [
    [
      'en',
      (n) => `Open post #${n} on the Board`,
      'idle 15 min / threshold 10 min',
      'Newest post #10, for context',
    ],
    [
      'pt-BR',
      (n) => `Abrir o post #${n} no Board`,
      'sem atividade 15 min / limite 10 min',
      'Post mais recente #10, como contexto',
    ],
  ]
  for (const [language, openName, pillText, contextText] of locales) {
    const { pane } = await openSwarm(originFixture({ withNoSeq: true }), { language })
    const runningRows = [...pane.querySelectorAll('[data-overview-section="running"] [data-running-row]')]
    const linkedRow = runningRows.find((r) => textOf(r).includes('impl draft'))
    const unlinkedRow = runningRows.find((r) => textOf(r).includes('draft without seq'))
    assert.equal(linkedRow !== undefined && unlinkedRow !== undefined, true, `${language}: both running rows mounted`)

    const taskBtn = req(linkedRow, '[data-preview-seq]')
    const threadBtn = req(req(pane, '[data-thread-card="thread-0"]'), '[data-preview-seq]')
    const leadBtn = req(req(pane, '[data-team-lead]'), '[data-preview-seq]')
    assert.deepEqual(
      [
        [taskBtn.tagName, textOf(taskBtn), taskBtn.getAttribute('aria-label')],
        [threadBtn.tagName, textOf(threadBtn), threadBtn.getAttribute('aria-label')],
        [leadBtn.tagName, textOf(leadBtn), leadBtn.getAttribute('aria-label')],
      ],
      [
        ['BUTTON', '#4', openName(4)],
        ['BUTTON', '#5', openName(5)],
        ['BUTTON', '#6', openName(6)],
      ],
      `${language}: preview links`,
    )
    assert.equal(absent(unlinkedRow, '[data-preview-seq]'), true, `${language}: no task preview link without last_post_seq`)
    assert.equal(absent(req(pane, '[data-thread-card="thread-1"]'), '[data-preview-seq]'), true, `${language}: no thread now link without last_post_seq`)

    const banner = req(pane, '[data-stall-banner]')
    const pill = req(banner, '[data-stall-pill]')
    assert.equal(textOf(pill), pillText, `${language}: Stall pill visible text unchanged`)
    assert.doesNotMatch(textOf(banner), /#10\b/, `${language}: no post number in Stall banner visible text`)
    assert.equal(pill.getAttribute('title'), contextText, `${language}: Stall pill title`)
    assert.equal(pill.getAttribute('aria-label'), `${pillText}. ${contextText}`, `${language}: Stall pill aria-label`)
    await teardown()
  }

  const { pane } = await openSwarm(originFixture({ leadSeq: null }))
  assert.equal(absent(req(pane, '[data-team-lead]'), '[data-preview-seq]'), true, 'Lead omits preview link without last_post_seq')
})
