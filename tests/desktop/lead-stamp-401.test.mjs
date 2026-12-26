// Members: the Lead's row carries the same stamp line as the workers, right after the head and
// left-aligned with the name: the waits tally, the Lead's last post #seq and, on a closed Swarm, the
// close post. There is no route item, no Run count, and a model or effort item only from a recorded
// Run (never a configured default). The head line keeps only the job, the handle and the state.
// jsdom has no layout engine, so left alignment is asserted from the DOM position and the inline
// style (no auto margin, no right justification), not from measured geometry.
// Never pass a DOM node, a document or a window to an assert call.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import { cleanup, member, memberRow, run, textOf } from './harness.mjs'
import { modelsHealth, openRouteMembers } from './members-route.mjs'

afterEach(cleanup)

const T = 1_800_000_000

const COPY = {
  en: {
    head: { active: 'Coordinator @coordinator Lead · Working', closed: 'Coordinator @coordinator Lead · Closed' },
    tally: 'Waiting: 1 verdict · 1 answer',
    lastPost: 'Last post #2',
    closePost: 'Swarm closed by the system, post #7',
  },
  'pt-BR': {
    head: { active: 'Coordenador @coordinator Lead · Trabalhando', closed: 'Coordenador @coordinator Lead · Encerrado' },
    tally: 'Aguardando: 1 veredito · 1 resposta',
    lastPost: 'Último post #2',
    closePost: 'Swarm encerrado pelo sistema, post #7',
  },
}

/** A Swarm whose Lead posted #2, with one worker awaiting a verdict and one waiting for an answer.
 *  The Lead carries a configured model, which is a routing setting and never a recorded Run value. */
function swarmOf({ state = 'active', leadSeq = 2 } = {}) {
  const lead =
    state === 'active'
      ? { role: 'coordinator', status: 'working', run_state: 'running', rule: 'run_active' }
      : { role: 'coordinator', status: 'idle', run_state: 'running', rule: 'swarm_closed' }
  const members = [
    member('coordinator', { ...lead, last_post_seq: leadSeq, configured_model: 'lead-configured-model', configured_reasoning_effort: 'high' }),
    member('coder-1', {
      run_state: 'stopped',
      status: 'done',
      rule: 'latest_post_done',
      state: 'awaiting_verdict',
      waiting_on: ['coordinator'],
      last_post_seq: 4,
      option: 'general',
      subagent_id: 'sa-1',
      dispatch_recorded: true,
      dispatch_option: 'general',
    }),
    member('coder-2', {
      run_state: 'stopped',
      status: 'review',
      rule: 'checkpoint_awaiting_review',
      state: 'waiting',
      waiting_on: ['coordinator'],
      last_post_seq: 5,
      option: 'general',
      subagent_id: 'sa-2',
      dispatch_recorded: true,
      dispatch_option: 'general',
    }),
  ]
  const runs = [
    run('coder-1', { subagent_id: 'sa-1', requested_option: 'general', model: 'model-alpha', reasoning_effort: 'high', started_at: T + 5, ended_at: T + 30, end_status: 'completed' }),
    run('coder-2', { subagent_id: 'sa-2', requested_option: 'general', model: 'model-beta', started_at: T + 6, ended_at: T + 31, end_status: 'completed' }),
  ]
  const posts = [
    { author: 'system', kind: 'system', text: 'Swarm opened.' }, // #1
    { author: 'coordinator', kind: 'brief', text: 'Build it @coder-1 and @coder-2.' }, // #2
    { author: 'coder-1', kind: 'post', text: 'Working.' }, // #3
    { author: 'coder-1', kind: 'post', text: '@coordinator [done] built' }, // #4
    { author: 'coder-2', kind: 'post', text: '@coordinator [checkpoint] question' }, // #5
    { author: 'coder-2', kind: 'post', text: 'More.' }, // #6
    ...(state === 'closed' ? [{ author: 'system', kind: 'system', text: '[done] Swarm closed: all checks verified.' }] : []), // #7
  ]
  return { state, members, runs, posts }
}

/** A models health whose main route names a configured model and effort. */
const health = () =>
  modelsHealth('main', {
    member_models_reason: 'main_route',
    member_models_message: 'Members use the main route general: lead-route-model, effort high.',
    member_models_values: { route: 'general', model: 'lead-route-model', effort: 'high' },
    default_route: 'general',
    model_routes: true,
  })

const open = (language, spec) => openRouteMembers({ language, health: health(), swarm: swarmOf(spec) })

const headOf = (row) => row?.querySelector('[data-member-head]') ?? null
const stampOf = (row) => row?.querySelector('[data-member-stamp]') ?? null

/** Item kinds of a stamp line in DOM order, separators skipped. */
const stampKinds = (stamp) =>
  [...(stamp?.children ?? [])]
    .filter((el) => el.getAttribute('aria-hidden') !== 'true')
    .map((el) => {
      if (el.hasAttribute('data-lead-tally')) return 'tally'
      if (el.hasAttribute('data-member-route')) return 'route'
      if (el.querySelector('[data-member-model]')) return 'model'
      if (el.hasAttribute('data-member-effort')) return 'effort'
      const control = el.getAttribute('data-member-control')
      if (control === 'last-post') return 'seq'
      if (control === 'close-post') return 'close'
      return `other:${textOf(el)}`
    })

/** Where the stamp sits: its own line right after the head, in the name's column, not pushed right. */
function lineOf(row) {
  const head = headOf(row)
  const stamp = stampOf(row)
  return {
    found: stamp !== null,
    insideHead: Boolean(head && stamp && head.contains(stamp)),
    afterHead: stamp !== null && head?.nextElementSibling === stamp,
    sameColumnAsName: stamp !== null && stamp.parentElement === head?.parentElement,
    marginInlineStart: stamp?.style.marginInlineStart ?? null,
    marginLeft: stamp?.style.marginLeft ?? null,
    justifyContent: stamp?.style.justifyContent ?? null,
    textAlign: stamp?.style.textAlign ?? null,
    flexWrap: stamp?.style.flexWrap ?? null,
  }
}

const LEFT_LINE = {
  found: true,
  insideHead: false,
  afterHead: true,
  sameColumnAsName: true,
  marginInlineStart: '',
  marginLeft: '',
  justifyContent: '',
  textAlign: '',
  flexWrap: 'wrap',
}

/** Every element inside the head that is pushed to the inline end or carries a stamp item. */
function rightAligned(head) {
  const found = []
  for (const el of [head, ...(head?.querySelectorAll('*') ?? [])]) {
    const s = el.style
    if (s.marginInlineStart === 'auto' || s.marginLeft === 'auto') found.push(`auto margin on ${el.tagName}`)
    if (['flex-end', 'end', 'right', 'space-between'].includes(s.justifyContent)) found.push(`justify ${s.justifyContent}`)
    if (['right', 'end'].includes(s.textAlign)) found.push(`text-align ${s.textAlign}`)
    if (el !== head && el.hasAttribute('data-member-stamp')) found.push('stamp inside the head')
    if (el.hasAttribute('data-member-control') && el.getAttribute('data-member-control') !== 'status') {
      found.push(`control ${el.getAttribute('data-member-control')} in the head`)
    }
  }
  return found
}

for (const language of ['en', 'pt-BR']) {
  const copy = COPY[language]

  test(`${language} open: the Lead's stamp is the line after the name, tally then #seq, left-aligned`, async () => {
    const { pane } = await open(language)
    const lead = memberRow(pane, 'coordinator')
    assert.equal(lead !== null, true, 'Lead row shown')
    assert.deepEqual(lineOf(lead), LEFT_LINE)
    assert.deepEqual(stampKinds(stampOf(lead)), ['tally', 'seq'])
    assert.equal(textOf(stampOf(lead)), `${copy.tally} · #2`)
    assert.equal(textOf(lead.querySelector('[data-lead-tally]')), copy.tally)
    assert.equal(lead.querySelector('[data-member-control="last-post"]')?.getAttribute('aria-label'), copy.lastPost)
  })

  test(`${language} open: the Lead's head keeps only the job, the handle and the state, nothing right-aligned`, async () => {
    const { pane } = await open(language)
    const head = headOf(memberRow(pane, 'coordinator'))
    assert.equal(textOf(head), copy.head.active)
    assert.deepEqual(rightAligned(head), [])
  })

  test(`${language} closed: the stamp holds the last post and then the close post, the head only the state`, async () => {
    const { pane } = await open(language, { state: 'closed' })
    const lead = memberRow(pane, 'coordinator')
    assert.deepEqual(lineOf(lead), LEFT_LINE)
    assert.deepEqual(stampKinds(stampOf(lead)), ['seq', 'close'])
    assert.equal(textOf(stampOf(lead)), '#2 · #7')
    const close = lead.querySelector('[data-member-control="close-post"]')
    assert.deepEqual(
      { tag: close?.tagName ?? null, type: close?.getAttribute('type') ?? null, aria: close?.getAttribute('aria-label') ?? null },
      { tag: 'BUTTON', type: 'button', aria: copy.closePost },
    )
    assert.equal(lead.querySelector('[data-member-control="last-post"]')?.getAttribute('aria-label'), copy.lastPost)
    assert.equal(textOf(headOf(lead)), copy.head.closed)
    assert.deepEqual(rightAligned(headOf(lead)), [])
  })

  test(`${language} closed without a Lead post: the stamp line holds the close post alone`, async () => {
    const { pane } = await open(language, { state: 'closed', leadSeq: null })
    const lead = memberRow(pane, 'coordinator')
    assert.deepEqual(lineOf(lead), LEFT_LINE)
    assert.deepEqual(stampKinds(stampOf(lead)), ['close'])
    assert.equal(textOf(stampOf(lead)), '#7')
    assert.equal(textOf(headOf(lead)), copy.head.closed)
    assert.deepEqual(rightAligned(headOf(lead)), [])
  })

  test(`${language}: the Lead's stamp has no route, no Run count and no configured model or effort`, async () => {
    for (const state of ['active', 'closed']) {
      const { pane } = await open(language, { state })
      const lead = memberRow(pane, 'coordinator')
      const text = textOf(lead)
      for (const word of ['lead-configured-model', 'lead-route-model', 'Run', 'general']) {
        assert.equal(text.includes(word), false, `${state}: the Lead row does not show ${word} (${text})`)
      }
      for (const sel of ['[data-member-route]', '[data-member-model]', '[data-member-effort]']) {
        assert.equal(lead.querySelector(sel) === null, true, `${state}: the Lead row has no ${sel}`)
      }
      await cleanup()
    }
  })
}

test('the worker rows keep their stamp line next to the Lead stamp', async () => {
  const { pane } = await open('en')
  const row = memberRow(pane, 'coder-1')
  assert.deepEqual(lineOf(row), LEFT_LINE)
  assert.deepEqual(stampKinds(stampOf(row)), ['route', 'model', 'effort', 'other:1 Run', 'seq'])
  assert.equal(textOf(stampOf(row)), 'Route: general · model-alpha · high · 1 Run · #4')
})

test('the ant avatar stays vertically centred on the Lead text block', async () => {
  const { pane } = await open('en', { state: 'closed' })
  const lead = memberRow(pane, 'coordinator')
  const [tile, body, ...rest] = [...lead.children]
  assert.equal(rest.length, 0, 'avatar tile and text block only')
  assert.equal(tile.querySelector('[data-ant]') !== null, true, 'first child holds the ant')
  assert.equal(body.contains(headOf(lead)) && body.contains(stampOf(lead)), true, 'head and stamp share the text block')
  assert.deepEqual([lead.style.display, lead.style.alignItems, tile.style.alignSelf, body.style.alignSelf], ['flex', 'center', '', ''])
})
