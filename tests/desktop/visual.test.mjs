// The visual round: Member cards by urgency, a real-looking "Jump to latest", one status per card
// header (run state in the tooltip), and two pt-BR phrases.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import { button, cleanup, click, fakeFeedLayout, member, openPane, scrollFeed, setup, textOf } from './harness.mjs'

afterEach(cleanup)

async function overviewOf(members, language, posts) {
  const env = await setup({ language, swarms: [{ id: 'sw1', title: 'Ship', members, ...(posts ? { posts } : {}) }] })
  const pane = await openPane(env)
  await click(button(pane, /Ship/))
  await env.tick()
  return { env, pane }
}

test('Team tiles are ordered by urgency, stable within a status, with excess behind +N', async () => {
  const { pane } = await overviewOf([
    member('ember', { status: 'done' }),
    member('ivy', { status: 'queued' }),
    member('river', { status: 'working' }),
    member('odd', { status: 'something_new' }),
    member('quinn', { status: 'review' }),
    member('brook', { status: 'working' }),
    member('sage', { status: 'needs_attention' }),
    member('wren', { status: 'idle', run_state: 'stopped' }),
  ])
  const order = [...pane.querySelectorAll('[data-team-tile]')]
    .map((tile) => tile.getAttribute('data-team-tile'))
    .filter((name) => name !== 'all')
  assert.deepEqual(order, ['sage', 'quinn', 'river'])
  assert.match(textOf(pane.querySelector('[data-team-more]')), /\+5\b/)
  assert.match(textOf(pane.querySelector('[data-overview-section="running"]')), /\bRunning\s+3\b/)
  assert.match(textOf(pane.querySelector('[data-overview-section="progress"]')), /1 of 8 tasks done/)
  assert.match(
    textOf(pane.querySelector('[data-overview-counters]')),
    /1 needs attention 1 in review 1 stopped/,
  )
})

test('"Jump to latest" is a floating pill on a theme surface', async () => {
  fakeFeedLayout({ clientHeight: 300, postHeight: 100 })
  const posts = Array.from({ length: 10 }, (_, i) => ({ author: 'impl-1', text: `post ${i + 1}` }))
  const env = await setup({ swarms: [{ id: 'sw1', title: 'Ship', members: [member('impl-1')], posts }] })
  const pane = await openPane(env)
  await click(button(pane, /Ship/))
  await env.tick()
  await click(button(pane, 'Board'))
  await scrollFeed(pane, 100)
  const latest = button(pane, 'Latest')
  const feed = pane.querySelector('[data-board-feed]')
  assert.equal(latest.tagName, 'BUTTON')
  assert.equal(latest.getAttribute('type'), 'button')
  assert.match(latest.style.border, /^1px solid var\(--[\w-]+/, 'a visible border from a theme variable')
  assert.match(latest.style.background, /^var\(--[\w-]+/, 'a surface from a theme variable')
  assert.match(latest.style.color, /^var\(--[\w-]+/)
  assert.equal(latest.style.position, 'absolute')
  assert.match(latest.style.borderRadius, /999|portal-radius-round/)
  assert.equal(feed.contains(latest), false, 'floats outside the scrolling feed')
  assert.equal(latest.parentElement.style.position, 'relative')
  await click(latest)
  assert.equal(feed.scrollTop, feed.scrollHeight - feed.clientHeight, 'same behaviour')
})

for (const [language, run, tip] of [
  ['en', 'stopped', /^Rule: The latest post reports completion · Run: stopped$/],
  ['pt-BR', 'parado', /^Regra: A última publicação informa que o trabalho foi concluído · Execução: parado$/],
]) {
  test(`${language}: a done task keeps the run state in its rule tooltip rather than inline`, async () => {
    const { pane } = await overviewOf(
      [member('ember', { status: 'done', run_state: 'stopped', rule: 'latest_post_done', last_post_seq: 1 })],
      language,
      [{ author: 'ember', text: '[done] task complete' }],
    )
    const progress = pane.querySelector('[data-overview-section="progress"]')
    await click(progress.querySelector('button[aria-expanded]'))
    assert.match(textOf(progress), /@ember/)
    assert.doesNotMatch(textOf(progress), new RegExp(run), 'no run-state label inline')
    assert.match(progress.querySelector('[data-tip]').getAttribute('data-tip'), tip)
  })
}

test('pt-BR: the empty state and the History tab use the approved phrases', async () => {
  const empty = await openPane(await setup({ language: 'pt-BR' }))
  assert.match(textOf(empty), /Ainda não há Swarms/)
  await cleanup()
  const { pane } = await overviewOf([member('impl-1')], 'pt-BR')
  assert.ok(button(pane, 'JSON'))
})
