// Attention #seq button markup, accessible name, omission, and Board jump without marking read.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'
import { pathToFileURL } from 'node:url'

import { PLUGIN_PATH, absent, button, cleanup, click, fakeFeedLayout, member, openPane, setup, textOf } from './harness.mjs'

afterEach(cleanup)

const { READ_MARK_DELAY_MS } = await import(pathToFileURL(PLUGIN_PATH).href)
const attnMember = (name, extra = {}) => member(name, { status: 'needs_attention', run_state: 'stopped', ...extra })
const posts = Array.from({ length: 10 }, (_, i) => ({ author: 'm-lead', text: `Board post ${i + 1}` }))

async function openOverview(swarm, options = {}) {
  const env = await setup({ ...options, swarms: [{ id: 'sw1', title: 'Ship', posts, ...swarm }] })
  const pane = await openPane(env)
  await click(button(pane, /Ship/))
  await env.tick()
  return { env, pane }
}

function assertSeqButton(line, seq, expectedName, label) {
  assert.equal(line !== null, true, `${label}: attention line rendered`)
  const btn = line.querySelector(`[data-attention-seq="${seq}"]`)
  assert.equal(btn !== null, true, `${label}: [data-attention-seq="${seq}"] rendered`)
  assert.equal(btn.tagName, 'BUTTON', `${label}: real <button>`)
  assert.equal(textOf(btn), `#${seq}`, `${label}: visible text #${seq}`)
  assert.equal(btn.getAttribute('aria-label'), expectedName, `${label}: accessible name`)
  const sep = [...line.querySelectorAll('[aria-hidden="true"]')].find((el) => textOf(el) === '·') ?? null
  assert.equal(sep !== null, true, `${label}: aria-hidden · separator`)
  assert.equal(Boolean(sep.compareDocumentPosition(btn) & 4), true, `${label}: separator precedes #${seq} button`)
}

test('numeric evidence_seq renders a real #seq button with EN and pt-BR accessible name after ·, while non-numeric omits it', async () => {
  const locales = [
    ['en', (n) => `Open post #${n} on the Board`],
    ['pt-BR', (n) => `Abrir o post #${n} no Board`],
  ]
  const members = [
    attnMember('m-lead', { reason: 'stopped_with_handoff', evidence_seq: 2, next_actor: 'coordinator' }),
    attnMember('m-wait', { reason: 'unanswered_question', evidence_seq: 3, next_actor: 'm-peer' }),
    attnMember('m-null', { reason: 'run_unconfirmed', run_state: 'running', evidence_seq: null, next_actor: 'coordinator' }),
    attnMember('m-str', { reason: 'ended_with_unread', evidence_seq: '5', next_actor: 'coordinator' }),
  ]
  const stall = {
    stalled: true,
    reason: 'stopped_with_handoff',
    next_actor: 'coordinator',
    evidence_seq: 4,
    needs_you: true,
    idle_seconds: 900,
    threshold_seconds: 600,
    last_activity_at: 1,
  }
  for (const [language, nameOf] of locales) {
    const { env, pane } = await openOverview({ members, stall: { ...stall } }, { language })
    const block = pane.querySelector('[data-overview-section="attention"][data-attention-block]')
    assert.equal(block !== null, true, `${language}: attention block rendered`)
    assertSeqButton(block.querySelector('[data-attention-line="needs_you"]'), 4, nameOf(4), `${language} needs_you`)
    assertSeqButton(block.querySelector('[data-attention-line="lead"][data-member="m-lead"]'), 2, nameOf(2), `${language} lead`)
    assertSeqButton(block.querySelector('[data-attention-line="wait"][data-member="m-wait"]'), 3, nameOf(3), `${language} wait`)

    for (const name of ['m-null', 'm-str']) {
      const line = block.querySelector(`[data-attention-line][data-member="${name}"]`)
      assert.equal(line !== null, true, `${language}/${name}: line rendered`)
      assert.equal(absent(line, '[data-attention-seq]'), true, `${language}/${name}: no #seq button`)
      assert.equal(line.querySelectorAll('button').length, 0, `${language}/${name}: no button in line`)
      assert.equal(textOf(line).includes('·'), false, `${language}/${name}: no · separator without #seq`)
    }

    env.backend.setStall('sw1', { evidence_seq: null })
    await env.tick()
    const youLine = pane.querySelector('[data-attention-line="needs_you"]')
    assert.equal(youLine !== null && absent(youLine, '[data-attention-seq]'), true, `${language}: needs_you omits button without numeric seq`)
    await cleanup()
  }
})

test('clicking #seq opens Board focused on that post and leaves saved read mark unchanged past READ_MARK_DELAY_MS', async () => {
  fakeFeedLayout({ clientHeight: 300, postHeight: 100 })
  const members = [
    attnMember('m-lead', { reason: 'stopped_with_handoff', evidence_seq: 2, next_actor: 'coordinator' }),
    attnMember('m-wait', { reason: 'unanswered_question', evidence_seq: 3, next_actor: 'm-peer' }),
  ]
  const stall = {
    stalled: true,
    reason: 'stopped_with_handoff',
    next_actor: 'coordinator',
    evidence_seq: 4,
    needs_you: true,
    idle_seconds: 900,
    threshold_seconds: 600,
    last_activity_at: 1,
  }
  const { env, pane } = await openOverview({ members, stall })
  env.ctx.storage.set('readMark.sw1', 1)

  const jumps = [
    ['[data-attention-line="lead"][data-member="m-lead"]', 2],
    ['[data-attention-line="wait"][data-member="m-wait"]', 3],
    ['[data-attention-line="needs_you"]', 4],
  ]
  for (const [selector, seq] of jumps) {
    const btn = pane.querySelector(`${selector} [data-attention-seq="${seq}"]`)
    assert.equal(btn !== null, true, `jump button #${seq} present`)
    await click(btn)
    const boardTab = pane.querySelector('[data-tab="board"]')
    assert.equal(boardTab?.getAttribute('aria-selected'), 'true', `#${seq}: selects Board tab`)
    const post = pane.querySelector(`[data-seq="${seq}"]`)
    assert.equal(post !== null, true, `#${seq}: post rendered`)
    assert.equal(post.getAttribute('data-focused'), 'true', `#${seq}: post marked data-focused`)
    await env.advance(READ_MARK_DELAY_MS + 250)
    assert.equal(env.ctx.storage.get('readMark.sw1', null), 1, `#${seq}: saved read mark stays 1`)
    await click(button(pane, 'Overview'))
  }
})
