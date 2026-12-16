// Overview attention block lines, ordering, deduplication, and empty/ended Swarms.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import { absent, button, cleanup, click, member, mount, openPane, setup, textOf } from './harness.mjs'

afterEach(cleanup)

const ATTENTION = 'var(--portal-status-attention, var(--ui-status-warning))'
const RAW_CODES = ['stopped_with_handoff', 'ended_with_unread', 'run_unconfirmed', 'unanswered_question', 'not_dispatched', 'no_activity', 'unknown', 'future_code_x']
const COPY = {
  en: {
    attn: 'Needs attention',
    you: 'Needs you',
    youLine: 'Needs you: nobody is running, and the next step needs your message to the Lead',
    stopped_with_handoff: 'Lead: continue @{m}, stopped with an unread handoff',
    ended_with_unread: 'Lead: continue @{m}, its Run ended with unread Mentions',
    run_unconfirmed: 'Lead: check @{m}, its Run is open but silent (unconfirmed)',
    unanswered_question: "Lead: answer @{m}'s question",
    not_dispatched: "Lead: send @{m}'s task again, it was never dispatched",
    unknown: 'Lead: check @{m}, the cause is unknown',
    wait: '@{m} waits on @{a}',
  },
  'pt-BR': {
    attn: 'Precisa de atenção',
    you: 'Precisa de você',
    youLine: 'Precisa de você: ninguém está em execução, e o próximo passo depende de uma mensagem sua ao Lead',
    stopped_with_handoff: 'Lead: continuar @{m}, que parou com um handoff não lido',
    ended_with_unread: 'Lead: continuar @{m}, cujo Run terminou com menções não lidas',
    run_unconfirmed: 'Lead: verificar @{m}, cujo Run está aberto, mas em silêncio (não confirmado)',
    unanswered_question: 'Lead: responder à pergunta de @{m}',
    not_dispatched: 'Lead: reenviar a tarefa de @{m}, que nunca foi despachada',
    unknown: 'Lead: verificar @{m}, a causa é desconhecida',
    wait: '@{m} aguarda @{a}',
  },
}

const fmt = (tpl, m, a = '') => tpl.replace('{m}', m).replace('{a}', a)
const attn = (name, extra = {}) => member(name, { status: 'needs_attention', run_state: 'stopped', ...extra })
const blockOf = (pane) => pane.querySelector('[data-overview-section="attention"][data-attention-block]')

async function openOverview(swarm, options = {}) {
  const env = await setup({ ...options, swarms: [{ id: 'sw1', title: 'Ship', ...swarm }] })
  const pane = await openPane(env)
  await click(button(pane, /Ship/))
  await env.tick()
  return { env, pane }
}

function assertNoRawCode(root, label) {
  const text = textOf(root)
  for (const code of RAW_CODES) {
    if (code !== 'unknown') assert.equal(text.includes(code), false, `${label}: raw "${code}" in text`)
    for (const el of [root, ...root.querySelectorAll('*')]) {
      assert.notEqual(textOf(el), code, `${label}: bare raw "${code}"`)
      for (const a of ['title', 'aria-label', 'data-tip']) assert.equal((el.getAttribute(a) ?? '').includes(code), false, `${label}: raw "${code}" in ${a}`)
    }
  }
}

test('every Member row reason renders its exact EN and pt-BR line, skips Lead, defaults missing next_actor to Lead, and normalizes unknown', async () => {
  const rows = [
    ['m-handoff', 'stopped_with_handoff', { reason: 'stopped_with_handoff', next_actor: 'coordinator' }],
    ['m-unread', 'ended_with_unread', { reason: 'ended_with_unread' }],
    ['m-silent', 'run_unconfirmed', { run_state: 'running', reason: 'run_unconfirmed', next_actor: 'coordinator' }],
    ['m-q-lead', 'unanswered_question', { reason: 'unanswered_question', next_actor: 'coordinator' }],
    ['m-q-missing', 'unanswered_question', { reason: 'unanswered_question' }],
    ['m-nd', 'not_dispatched', { reason: 'not_dispatched', next_actor: 'coordinator' }],
    ['m-unk', 'unknown', { reason: 'unknown' }],
    ['m-missing', 'unknown', {}],
    ['m-bogus', 'unknown', { reason: 'future_code_x' }],
  ]
  const members = [
    attn('coordinator', { role: 'coordinator', reason: 'stopped_with_handoff', next_actor: 'coordinator' }),
    ...rows.map(([name, , extra]) => attn(name, extra)),
    attn('m-wait', { reason: 'unanswered_question', next_actor: 'm-peer' }),
  ]
  for (const [lang, c] of Object.entries(COPY)) {
    const { pane } = await openOverview({ members }, { language: lang })
    const block = blockOf(pane)
    assert.equal(block !== null, true, `${lang}: attention block rendered`)
    assert.equal(block.getAttribute('aria-label'), c.attn, `${lang}: neutral aria-label`)
    const actual = [...block.querySelectorAll('[data-attention-line]')].map((el) => [el.getAttribute('data-attention-line'), el.getAttribute('data-member'), el.getAttribute('data-reason'), textOf(el)])
    const expected = [...rows.map(([n, r]) => ['lead', n, r, fmt(c[r], n)]), ['wait', 'm-wait', 'unanswered_question', fmt(c.wait, 'm-wait', 'm-peer')]]
    assert.deepEqual(actual, expected, `${lang}: lines match exact copy and order`)
    const nd = block.querySelector('[data-member="m-nd"]')
    assert.equal(nd !== null && absent(nd, '[data-attention-seq]') && nd.querySelectorAll('button').length === 0, true, `${lang}: m-nd has no #seq button`)
    assert.equal(textOf(nd).includes('·'), false, `${lang}: m-nd has no · separator`)
    assert.equal(absent(block, '[data-member="coordinator"]'), true, `${lang}: Lead row gives no line`)
    assertNoRawCode(block, `${lang} attention block`)
    await cleanup()
  }
})

test('fixed order is needs_you, lead rows, wait rows, with Stall banner after attention block in both languages', async () => {
  const members = [
    attn('w-1', { reason: 'unanswered_question', next_actor: 'p-1' }), attn('l-1', { reason: 'stopped_with_handoff', next_actor: 'coordinator' }),
    attn('w-2', { reason: 'unanswered_question', next_actor: 'p-2' }), attn('l-2', { reason: 'ended_with_unread', next_actor: 'coordinator' }),
  ]
  const stall = { stalled: true, reason: 'no_activity', next_actor: 'coordinator', needs_you: true, idle_seconds: 900, threshold_seconds: 600, last_activity_at: 1 }
  for (const [lang, c] of Object.entries(COPY)) {
    const { pane } = await openOverview({ members, stall }, { language: lang })
    const block = blockOf(pane)
    const banner = pane.querySelector('[data-stall-banner]')
    assert.equal(block !== null && banner !== null, true, `${lang}: block and banner rendered`)
    assert.equal(block.getAttribute('aria-label'), c.you, `${lang}: needs_you aria-label`)
    assert.equal(Boolean(block.compareDocumentPosition(banner) & 4), true, `${lang}: banner sits after attention block`)
    const lines = [...block.querySelectorAll('[data-attention-line]')]
    const order = lines.map((el) => [el.getAttribute('data-attention-line'), el.getAttribute('data-member')])
    assert.deepEqual(order, [['needs_you', null], ['lead', 'l-1'], ['lead', 'l-2'], ['wait', 'w-1'], ['wait', 'w-2']], `${lang}: needs_you then lead in API order then wait in API order`)
    assert.equal(textOf(lines[0]), c.youLine, `${lang}: exact needs_you line`)
    const loud = [...lines[0].querySelectorAll('*')].find((el) => el.style.background === ATTENTION) ?? null
    assert.equal(loud !== null && textOf(loud) === c.you && loud.style.color === 'var(--ui-bg-chrome)' && loud.style.fontWeight === '600', true, `${lang}: loud Needs you`)
    await cleanup()
  }
})

test('equal (member, reason) rows collapse to one line while distinct pairs stay separate', async () => {
  const members = [
    attn('impl-a', { reason: 'stopped_with_handoff', next_actor: 'coordinator' }), attn('impl-a', { reason: 'stopped_with_handoff', next_actor: 'coordinator' }),
    attn('impl-b', { reason: 'stopped_with_handoff', next_actor: 'coordinator' }), attn('impl-a', { reason: 'ended_with_unread', next_actor: 'coordinator' }),
    attn('v-1', { reason: 'unanswered_question', next_actor: 'impl-b' }), attn('v-1', { reason: 'unanswered_question', next_actor: 'impl-b' }),
  ]
  const { pane } = await openOverview({ members })
  const block = blockOf(pane)
  assert.equal(block !== null, true, 'attention block rendered')
  const pairs = [...block.querySelectorAll('[data-attention-line]')].map((el) => `${el.getAttribute('data-member')}:${el.getAttribute('data-reason')}`)
  assert.deepEqual(pairs, ['impl-a:stopped_with_handoff', 'impl-b:stopped_with_handoff', 'impl-a:ended_with_unread', 'v-1:unanswered_question'])
})

test('healthy Swarm, non-attention Members, and closed or abandoned Swarms render no attention block or cues', async () => {
  const quiet = [
    member('coordinator', { role: 'coordinator', status: 'working' }), member('m-work', { status: 'working', run_state: 'running' }),
    member('m-rev', { status: 'review', run_state: 'stopped' }), member('m-idle', { status: 'idle', run_state: 'stopped' }),
    member('m-queue', { status: 'queued', run_state: 'planned' }), member('m-done', { status: 'done', run_state: 'stopped' }),
  ]
  const env = await setup({ swarms: [{ id: 'sw1', title: 'Ship', members: quiet }] })
  const pane = await openPane(env)
  const chip = await mount(env.contribution('statusBar.right').render())
  const row = pane.querySelector('[data-swarm-row="sw1"]')
  assert.equal(absent(row, '[data-needs-you]') && absent(row, '[data-needs-attention]') && absent(chip, '[data-needs-you]') && absent(chip, '[data-needs-attention]'), true, 'healthy cues absent')
  await click(row)
  await env.tick()
  assert.equal(absent(pane, '[data-attention-block]') && absent(pane, '[data-stall-banner]'), true, 'healthy Overview clean')
  env.backend.setMembers('sw1', [...quiet, attn('m-attn', { reason: 'stopped_with_handoff', next_actor: 'coordinator' })])
  await env.tick()
  const block = blockOf(pane)
  assert.equal(block !== null, true, 'active needs_attention Member renders attention block')
  assert.deepEqual([...block.querySelectorAll('[data-attention-line]')].map((el) => el.getAttribute('data-member')), ['m-attn'])
  env.backend.setStall('sw1', { stalled: true, reason: 'stopped_with_handoff', next_actor: 'coordinator', needs_you: true, idle_seconds: 900, threshold_seconds: 600 })
  for (const state of ['closed', 'abandoned']) {
    env.backend.setState('sw1', state)
    await env.tick()
    assert.equal(absent(pane, '[data-attention-block]'), true, `${state} Swarm renders no attention block`)
  }
})
