// Blocked work in the Overview: a thread quotes the post that asks, Progress counts the open threads, and
// the alert follows the Member chosen in Team.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import { absent, cleanup, click, member, openPane, setup, textOf } from './harness.mjs'

afterEach(cleanup)

const COPY = {
  en: { asks: '@coder-1 asks', waits: '@coder-1 waits on @qa-1', now: 'Now', waitingOn: 'Waiting on @coordinator', tasks: (done, n) => `${done} of ${n} tasks done`, open: (n) => (n === 1 ? '1 thread open' : `${n} threads open`), wait: '@coder-1 waits on @qa-1', decisions: '2 decisions wait', lead: 'Lead: check @coder-3' },
  'pt-BR': { asks: '@coder-1 pergunta', waits: '@coder-1 aguarda @qa-1', now: 'Agora', waitingOn: 'Aguardando @coordinator', tasks: (done, n) => `${done} de ${n} tarefas concluídas`, open: (n) => (n === 1 ? '1 frente aberta' : `${n} frentes abertas`), wait: '@coder-1 aguarda @qa-1', decisions: '2 decisões', lead: 'Lead: verificar @coder-3' },
}
const ATTENTION = 'var(--portal-status-attention, var(--ui-status-warning))'

const STATE = {
  working: { status: 'working', state: 'working', run_state: 'running', rule: 'run_active' },
  asks: { status: 'needs_attention', state: 'waiting', run_state: 'stopped', rule: 'unanswered_question', reason: 'unanswered_question', waiting_on: ['coordinator'], next_actor: 'coordinator' },
  checkpoint: { status: 'review', state: 'waiting', run_state: 'stopped', rule: 'checkpoint_awaiting_review', waiting_on: ['qa-1'] },
  delivery: { status: 'done', state: 'awaiting_verdict', run_state: 'stopped', rule: 'latest_post_done', waiting_on: ['qa-1'] },
  accepted: { status: 'done', state: 'accepted', run_state: 'stopped', rule: 'latest_post_done' },
  unread: { status: 'needs_attention', state: 'must_act', run_state: 'stopped', rule: 'ended_with_unread', reason: 'ended_with_unread', next_actor: 'coordinator' },
  silent: { status: 'needs_attention', state: 'must_act', run_state: 'running', rule: 'run_unconfirmed', reason: 'run_unconfirmed', next_actor: 'coordinator' },
  queued: { status: 'queued', state: 'queued', run_state: 'planned', rule: 'awaiting_start' },
}
const lead = () => member('coordinator', { role: 'coordinator', state: 'lead' })
/** A worker whose latest post is `seq`, as the projection reports it: a question carries it as evidence too. */
const worker = (name, kind, seq = null, posts = [], extra = {}) =>
  member(name, { ...STATE[kind], last_post_seq: seq, last_post_preview: seq === null ? null : (posts[seq - 1]?.text ?? '').slice(0, 120), ...(kind === 'asks' ? { evidence_seq: seq } : {}), ...extra })
const thread = (title, ...owners) => ({ title, tasks: owners.map((owner) => ({ title: `Task ${owner}`, owner })) })

async function openOverview(spec, options = {}) {
  const env = await setup({ ...options, swarms: [{ id: 'sw1', title: 'Long plan', ...spec, members: [lead(), ...spec.members] }] })
  const pane = await openPane(env)
  await click(pane.querySelector('[data-swarm-row="sw1"]'))
  await env.tick()
  return { env, pane }
}
const card = (pane, i = 0) => pane.querySelector(`[data-thread-card="thread-${i}"]`)
const asksOf = (root) => [...root.querySelectorAll('[data-thread-ask]')].map((el) => [el.getAttribute('data-thread-ask'), textOf(el)])
const previews = (root) => [...root.querySelectorAll('[data-preview-seq]')].map((el) => el.getAttribute('data-preview-seq'))
const progressHead = (pane) => textOf(pane.querySelector('[data-overview-section="progress"] button[aria-expanded]'))
const alertLines = (pane) => [...pane.querySelectorAll('[data-overview-section="attention"] [data-attention-line]')].map((el) => `${el.getAttribute('data-attention-line')}:${el.getAttribute('data-member') ?? ''}`)

for (const [language, c] of Object.entries(COPY)) {
  test(`${language}: a blocked thread quotes the question, and its link opens the Board at it`, async () => {
    const posts = [{ author: 'coder-2', text: 'reading' }, { author: 'coder-1', text: '@coordinator `Which` schema do I keep?\nThe old one has no key.' }]
    const members = [worker('coder-1', 'asks', 2, posts), worker('coder-2', 'working', 1, posts)]
    const { pane } = await openOverview({ members, posts, plan: { threads: [thread('Payments', 'coder-1', 'coder-2')] } }, { language })
    const root = card(pane)
    assert.deepEqual(asksOf(root), [['question', `${c.asks}: Which schema do I keep? The old one has no key. · #2`]])
    assert.equal(root.querySelector('[data-thread-ask] span[title]').getAttribute('title'), posts[1].text)
    assert.deepEqual(previews(root).filter((seq) => seq === '2'), [], 'the same post is not shown twice')
    assert.equal(textOf(root.querySelector('[data-thread-state]')), c.waitingOn)
    await click(root.querySelector('[data-ask-seq="2"]'))
    assert.equal(pane.querySelector('[data-tab="board"]').getAttribute('aria-selected'), 'true')
    assert.equal(pane.querySelector('[data-seq="2"]').getAttribute('data-focused'), 'true')
  })

  test(`${language}: outside the loaded posts the ask is its link alone, and the latest news keeps its text`, async () => {
    const posts = [{ author: 'coder-1', text: '@coordinator Which schema do I keep?' }, ...Array.from({ length: 220 }, (_, i) => ({ author: 'coordinator', text: `note ${i}` }))]
    const { pane } = await openOverview({ members: [worker('coder-1', 'asks', 1, posts)], posts, plan: { threads: [thread('Payments', 'coder-1')] } }, { language })
    const root = card(pane)
    assert.deepEqual(asksOf(root), [['question', `${c.asks} · #1`]])
    assert.match(textOf(root), new RegExp(`${c.now} Which schema do I keep\\?`))
  })

  test(`${language}: a checkpoint and a delivery that wait quote the latest post, never another evidence`, async () => {
    const posts = [{ author: 'qa-1', text: 'unrelated' }, { author: 'coder-1', text: '@qa-1 [checkpoint] Parser ready' }]
    for (const [kind, state] of [['checkpoint', 'moving'], ['delivery', 'done']]) {
      const { env, pane } = await openOverview({ members: [worker('coder-1', kind, 2, posts, { evidence_seq: 1 }), worker('qa-1', 'working', 1, posts)], posts, plan: { threads: [thread('Parser', 'coder-1')] } }, { language })
      assert.deepEqual(asksOf(card(pane)), [[kind, `${c.waits}: Parser ready · #2`]])
      assert.equal(card(pane).querySelector('[data-thread-state]').getAttribute('data-thread-state'), state)
      assert.equal(card(pane).style.boxShadow, '', 'only a thread that needs attention has the edge')
      await cleanup()
      env.unload()
    }
  })

  test(`${language}: Progress counts the open threads of the Plan, for the chosen Member too`, async () => {
    const members = [worker('coder-1', 'working', 1), worker('coder-2', 'accepted'), worker('coder-3', 'queued')]
    const plan = { threads: [thread('A', 'coder-1', 'coder-2'), thread('B', 'coder-2'), thread('C', 'coder-3'), 'Only a label'], tasks: [{ title: 'Stray', owner: 'coder-1' }] }
    const { env, pane } = await openOverview({ members, plan }, { language })
    assert.equal(progressHead(pane), `${c.tasks(2, 5)} · ${c.open(2)}`)
    await click(pane.querySelector('[data-team-tile="coder-1"]'))
    assert.equal(progressHead(pane), `${c.tasks(0, 2)} · ${c.open(1)}`)
    await click(pane.querySelector('[data-team-tile="coder-2"]'))
    assert.equal(progressHead(pane), c.tasks(2, 2), 'no open thread, no count')
    await click(pane.querySelector('[data-team-tile="all"]'))
    env.backend.setPlan('sw1', { tasks: plan.tasks })
    await env.tick()
    assert.equal(progressHead(pane).includes(c.open(1).slice(2)), false, 'a flat Plan has no count')
  })

  test(`${language}: with a Member chosen in Team the alert keeps only that Member's waits; what speaks for the Swarm stays`, async () => {
    const waits = { waiting_on: ['qa-1'], next_actor: 'qa-1' }
    const members = [worker('coder-1', 'asks', 1, [], waits), worker('coder-2', 'asks', 2, [], waits), worker('coder-3', 'silent', 3), worker('qa-1', 'working', 4)]
    const spec = { members, plan: { threads: [thread('A', 'coder-1', 'coder-2')] }, open_decisions: 2, stall: { stalled: true, needs_you: true, reason: 'run_unconfirmed', evidence_seq: null, idle_seconds: 900, threshold_seconds: 600, last_activity_at: 1_800_000_000 } }
    const { env, pane } = await openOverview(spec, { language })
    const detail = env.backend.detail
    env.backend.detail = (swarm, query) => ({ ...detail(swarm, query), open_decisions: 2 })
    env.backend.addPost('sw1', { author: 'qa-1', text: 'hello' })
    await env.tick()
    const all = ['decisions:', 'needs_you:', 'lead:coder-3', 'wait:coder-1', 'wait:coder-2']
    assert.deepEqual(alertLines(pane), all)
    await click(pane.querySelector('[data-team-tile="coder-1"]'))
    assert.deepEqual(alertLines(pane), ['decisions:', 'needs_you:', 'lead:coder-3', 'wait:coder-1'])
    const text = textOf(pane.querySelector('[data-overview-section="attention"]'))
    for (const words of [c.wait, c.decisions, c.lead]) assert.equal(text.includes(words), true, words)
    assert.equal(absent(pane, '[data-stall-banner]'), false)
    await click(pane.querySelector('[data-team-tile="qa-1"]'))
    assert.deepEqual(alertLines(pane), ['decisions:', 'needs_you:', 'lead:coder-3'])
    await click(pane.querySelector('[data-team-tile="all"]'))
    assert.deepEqual(alertLines(pane), all)
  })
}

test('the Stall says its reason again when the filter hides the line that said it', async () => {
  const waits = { waiting_on: ['qa-1'], next_actor: 'qa-1' }
  const stall = { stalled: true, needs_you: false, reason: 'unanswered_question', evidence_seq: 1, idle_seconds: 900, threshold_seconds: 600, last_activity_at: 1_800_000_000 }
  const { pane } = await openOverview({ members: [worker('coder-1', 'asks', 1, [], waits), worker('qa-1', 'queued')], plan: { threads: [thread('A', 'coder-1')] }, stall })
  assert.equal(absent(pane, '[data-stall-reason]'), true)
  await click(pane.querySelector('[data-team-tile="qa-1"]'))
  assert.equal(absent(pane, '[data-overview-section="attention"]'), true)
  assert.equal(absent(pane, '[data-stall-reason]'), false)
})

test('every question of a thread is shown once; without one, only the newest checkpoint, else the newest delivery', async () => {
  const names = ['coder-1', 'coder-2', 'coder-3', 'coder-4', 'coder-5', 'coder-6']
  const posts = names.map((author) => ({ author, text: `from ${author}` }))
  const members = [...names.map((name, i) => worker(name, ['asks', 'checkpoint', 'delivery'][i % 3], i + 1, posts)), worker('qa-1', 'working')]
  const plan = { threads: [thread('All', ...names, 'coder-1'), thread('Rest', 'coder-2', 'coder-3', 'coder-5', 'coder-6'), thread('Delivered', 'coder-3', 'coder-6')] }
  const { pane } = await openOverview({ members, posts, plan })
  const seqs = (i) => [...card(pane, i).querySelectorAll('[data-ask-seq]')].map((el) => el.getAttribute('data-ask-seq'))
  assert.deepEqual([seqs(0), seqs(1), seqs(2)], [['1', '4'], ['5'], ['6']])
  assert.deepEqual(previews(card(pane, 0)), ['6'], 'a newer post of another Member keeps its line')
  assert.deepEqual(previews(card(pane, 2)), [])
})

test('an unread handoff and a silent Run quote no post', async () => {
  const posts = [{ author: 'coordinator', text: '@coder-1 go on' }, { author: 'coder-1', text: 'parser half way' }]
  for (const kind of ['unread', 'silent']) {
    const { env, pane } = await openOverview({ members: [worker('coder-1', kind, 2, posts, { evidence_seq: 1 })], posts, plan: { threads: [thread('Parser', 'coder-1')] } })
    assert.deepEqual(asksOf(card(pane)), [])
    assert.match(textOf(card(pane)), /Now parser half way · #2/)
    await cleanup()
    env.unload()
  }
})

test('a thread that needs attention has an edge beside its words, and a closed Swarm shows neither edge nor ask', async () => {
  const posts = [{ author: 'coder-1', text: 'Which schema?' }]
  const { env, pane } = await openOverview({ members: [worker('coder-1', 'asks', 1, posts), worker('coder-2', 'working')], posts, plan: { threads: [thread('A', 'coder-1'), thread('B', 'coder-2')] } })
  assert.equal(card(pane).style.boxShadow, `inset 3px 0 0 ${ATTENTION}`)
  assert.equal(textOf(card(pane).querySelector('[data-thread-state]')), COPY.en.waitingOn)
  assert.equal(card(pane, 1).style.boxShadow, '')
  env.backend.setState('sw1', 'closed')
  await env.tick()
  assert.equal(card(pane).style.boxShadow, '')
  assert.deepEqual(asksOf(card(pane)), [])
  assert.deepEqual(previews(card(pane)), ['1'])
})
