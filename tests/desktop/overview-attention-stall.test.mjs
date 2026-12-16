// Stall banner [data-stall-reason] copy, raw-code prohibition, and banner/line deduplication.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import { absent, button, cleanup, click, member, openPane, setup, textOf } from './harness.mjs'

afterEach(cleanup)

const STALL_COPY = {
  en: {
    unanswered_question: "A Member's question has no answer yet.",
    ended_with_unread: "A Member's Run ended with unread Mentions.",
    stopped_with_handoff: 'A Member stopped with an unread handoff.',
    run_unconfirmed: "A Member's Run is open but silent (unconfirmed), so it does not count as running.",
    not_dispatched: "A Member's task was never dispatched.",
    no_activity: 'The remaining work is still queued: no Member has started it.',
    unknown: 'The cause is unknown.',
  },
  'pt-BR': {
    unanswered_question: 'A pergunta de um Membro ainda não tem resposta.',
    ended_with_unread: 'O Run de um Membro terminou com menções não lidas.',
    stopped_with_handoff: 'Um Membro parou com um handoff não lido.',
    run_unconfirmed: 'O Run de um Membro está aberto, mas em silêncio (não confirmado), e não conta como em execução.',
    not_dispatched: 'A tarefa de um Membro nunca foi despachada.',
    no_activity: 'O trabalho restante continua na fila: nenhum Membro o começou.',
    unknown: 'A causa é desconhecida.',
  },
}

const ALL_CODES = [...Object.keys(STALL_COPY.en), 'brand_new_code', 'mystery_code', 'idle_unfinished_work']
const baseStall = (reason, extra = {}) => ({ stalled: true, reason, idle_seconds: 900, threshold_seconds: 600, last_activity_at: 1, ...extra })

async function openOverview(swarm, options = {}) {
  const env = await setup({ ...options, swarms: [{ id: 'sw1', title: 'Ship', ...swarm }] })
  const pane = await openPane(env)
  await click(button(pane, /Ship/))
  await env.tick()
  return { env, pane }
}

function assertNoRawCode(root, label) {
  const text = textOf(root)
  for (const code of ALL_CODES) {
    if (code !== 'unknown') assert.equal(text.includes(code), false, `${label}: raw "${code}" in text`)
    for (const el of [root, ...root.querySelectorAll('*')]) {
      assert.notEqual(textOf(el), code, `${label}: bare raw "${code}"`)
      for (const a of ['title', 'aria-label', 'data-tip']) assert.equal((el.getAttribute(a) ?? '').includes(code), false, `${label}: raw "${code}" in ${a}`)
    }
  }
}

test('all 7 Stall reasons plus out-of-list and missing reasons render exact EN and pt-BR sentences with no raw codes', async () => {
  const cases = [
    ['unanswered_question', 'unanswered_question'],
    ['ended_with_unread', 'ended_with_unread'],
    ['stopped_with_handoff', 'stopped_with_handoff'],
    ['run_unconfirmed', 'run_unconfirmed'],
    ['not_dispatched', 'not_dispatched'],
    ['no_activity', 'no_activity'],
    ['unknown', 'unknown'],
    ['brand_new_code', 'unknown'],
    [null, 'unknown'],
  ]
  for (const [language, copy] of Object.entries(STALL_COPY)) {
    const { env, pane } = await openOverview(
      {
        members: [member('impl-1', { status: 'idle', run_state: 'stopped' })],
        stall: baseStall('no_activity'),
      },
      { language },
    )
    for (const [rawReason, expectedKey] of cases) {
      env.backend.setStall('sw1', baseStall(rawReason))
      await env.tick()
      assert.equal(absent(pane, '[data-attention-block]'), true, `${language}/${rawReason}: no lines means no attention block`)
      const banner = pane.querySelector('[data-stall-banner]')
      assert.equal(banner !== null, true, `${language}/${rawReason}: Stall banner rendered`)
      const reasonEl = banner.querySelector('[data-stall-reason]')
      assert.equal(reasonEl !== null, true, `${language}/${rawReason}: [data-stall-reason] rendered`)
      assert.equal(textOf(reasonEl), copy[expectedKey], `${language}/${rawReason}: exact sentence`)
      assertNoRawCode(banner, `${language}/${rawReason}`)
    }
    await cleanup()
  }
})

test('Stall banner omits [data-stall-reason] when a shown attention line has that Member reason, and keeps it when distinct', async () => {
  const memberCases = [
    ['stopped_with_handoff', { run_state: 'stopped', next_actor: 'coordinator' }],
    ['ended_with_unread', { run_state: 'stopped', next_actor: 'coordinator' }],
    ['run_unconfirmed', { run_state: 'running', next_actor: 'coordinator' }],
    ['unanswered_question', { run_state: 'stopped', next_actor: 'coordinator' }],
    ['unanswered_question', { run_state: 'stopped', next_actor: 'peer-1' }],
    ['not_dispatched', { run_state: 'stopped', next_actor: 'coordinator' }],
  ]
  for (const [reason, extra] of memberCases) {
    const { pane } = await openOverview({
      members: [member('impl-1', { status: 'needs_attention', reason, ...extra })],
      stall: baseStall(reason, { next_actor: extra.next_actor }),
    })
    const block = pane.querySelector('[data-overview-section="attention"][data-attention-block]')
    const banner = pane.querySelector('[data-stall-banner]')
    assert.equal(block !== null && banner !== null, true, `${reason}: block and banner rendered`)
    assert.equal(block.querySelector(`[data-attention-line][data-reason="${reason}"]`) !== null, true, `${reason}: line shown`)
    assert.equal(absent(banner, '[data-stall-reason]'), true, `${reason}: duplicate banner sentence omitted`)
    assertNoRawCode(block, `${reason} block`)
    assertNoRawCode(banner, `${reason} banner`)
    await cleanup()
  }

  // Distinct reason: Member shows stopped_with_handoff, Stall says ended_with_unread -> banner keeps its sentence.
  const { pane } = await openOverview({
    members: [member('impl-1', { status: 'needs_attention', run_state: 'stopped', reason: 'stopped_with_handoff', next_actor: 'coordinator' })],
    stall: baseStall('ended_with_unread', { next_actor: 'coordinator' }),
  })
  const reasonEl = pane.querySelector('[data-stall-banner] [data-stall-reason]')
  assert.equal(reasonEl !== null, true, 'distinct Stall reason stays on banner')
  assert.equal(textOf(reasonEl), STALL_COPY.en.ended_with_unread)
})

test('Stall banner always renders [data-stall-reason] for no_activity and unknown even alongside attention lines', async () => {
  const cases = [
    ['no_activity with needs_you line', [member('impl-1', { status: 'queued', run_state: 'planned' })], baseStall('no_activity', { next_actor: 'coordinator', needs_you: true }), STALL_COPY.en.no_activity],
    ['unknown with unknown Member line', [member('impl-1', { status: 'needs_attention', run_state: 'stopped', reason: 'unknown' })], baseStall('unknown'), STALL_COPY.en.unknown],
    ['out-of-list Stall reason with unknown Member line', [member('impl-1', { status: 'needs_attention', run_state: 'stopped', reason: 'mystery_code' })], baseStall('mystery_code'), STALL_COPY.en.unknown],
  ]
  for (const [label, members, stall, expected] of cases) {
    const { pane } = await openOverview({ members, stall })
    const block = pane.querySelector('[data-overview-section="attention"][data-attention-block]')
    const banner = pane.querySelector('[data-stall-banner]')
    assert.equal(block !== null && banner !== null, true, `${label}: block and banner rendered`)
    const reasonEl = banner.querySelector('[data-stall-reason]')
    assert.equal(reasonEl !== null, true, `${label}: [data-stall-reason] always shown`)
    assert.equal(textOf(reasonEl), expected, `${label}: exact sentence`)
    assertNoRawCode(block, `${label} block`)
    assertNoRawCode(banner, `${label} banner`)
    await cleanup()
  }
})

test('no_activity with a done Member and queued work shows the new sentence without stale claims in both languages', async () => {
  const members = [member('impl-1', { status: 'done', run_state: 'stopped' }), member('impl-2', { status: 'queued', run_state: 'planned' })]
  for (const [language, copy] of Object.entries(STALL_COPY)) {
    const { pane } = await openOverview({ members, stall: baseStall('no_activity') }, { language })
    const bannerText = textOf(pane.querySelector('[data-stall-banner]'))
    assert.equal(bannerText.includes(copy.no_activity), true, `${language}: new no_activity sentence`)
    assert.equal(bannerText.includes('has started yet') || bannerText.includes('começou ainda'), false, `${language}: omits stale claim`)
    await cleanup()
  }
})
