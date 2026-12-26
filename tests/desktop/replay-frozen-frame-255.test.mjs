import assert from 'node:assert/strict'
import { test } from 'node:test'

import { PLUGIN_PATH, act, button, cleanup, click, member, openPane, setup, textOf, type } from './harness.mjs'

const { boardMessages, fullDetail, REPLAY_CHECKPOINT_EVERY } = await import(new URL(`file://${PLUGIN_PATH}`).href)

const swarm = (id, count) => ({
  id, title: id,
  members: [member('coordinator', { role: 'coordinator' }), member('worker')],
  posts: Array.from({ length: count }, (_, i) => ({ author: 'worker', text: `@coordinator ${id} step ${i + 1}` })),
})

async function openGraph(t, swarms) {
  const env = await setup({ swarms })
  t.after(async () => { await cleanup(); env.unload() })
  const pane = await openPane(env)
  await click(pane.querySelector(`[data-swarm-row="${swarms[0].id}"]`))
  await env.tick()
  await click(button(pane, 'Graph'))
  return { env, pane, store: env.contribution('statusBar.right').render().props.value.store }
}

const caption = (pane) => textOf(pane.querySelector('[data-replay-caption]'))
const back = (pane) => click(pane.querySelector('[data-replay-control="back"]'))

test('switching Swarms on Graph drops the frozen Replay frame and starts live', async (t) => {
  const { env, pane, store } = await openGraph(t, [swarm('Alpha', 3), swarm('Beta', 3)])
  await back(pane)
  assert.match(caption(pane), /Alpha step 2/)

  // Publish the loaded selection in one render. Going through the list or loading screen
  // would discard Graph even if it failed to reset Replay for a different Swarm.
  const detail = fullDetail('Beta', await env.ctx.rest('/swarms/Beta'))
  await act(async () => store.set({ selectedId: 'Beta', detail, history: null }))
  assert.equal(pane.querySelector('[data-tab="graph"]').getAttribute('aria-selected'), 'true')
  assert.match(textOf(pane), /Beta/)
  assert.doesNotMatch(caption(pane), /Alpha/)
  assert.equal(pane.querySelector('[data-replay-control="live"]').getAttribute('aria-pressed'), 'true')
  assert.equal(pane.querySelector('[data-graph-summary]').getAttribute('data-replay-position'), null)
  await back(pane)
  assert.match(caption(pane), /Beta step 2/)
})

test('Replay slider seeks read at most one checkpoint interval of post authors', async (t) => {
  const stride = REPLAY_CHECKPOINT_EVERY
  const count = 6 * stride
  const { pane, store } = await openGraph(t, [swarm('Long', count)])
  // Mentions loads the whole Board, so the probe below sits on every post.
  await click(pane.querySelector('[data-graph-view="mentions"]'))
  await click(pane.querySelector('[data-graph-view="colony"]'))
  const { detail, history } = store.get()
  const posts = boardMessages(detail, history)
  assert.equal(posts.length, count)

  // Count distinct posts, not repeated reads for rendering the same author or caption.
  const seen = new Set()
  for (const post of posts) {
    const { author, seq } = post
    Object.defineProperty(post, 'author', { get() { seen.add(seq); return author } })
  }
  await back(pane)
  assert.equal(seen.size, count, 'the probe sees every post during the initial freeze')
  for (const k of [4 * stride + 7, 2 * stride + 19, 5 * stride + 1]) {
    seen.clear()
    await type(pane.querySelector('[data-replay-slider]'), String(k))
    assert.equal(pane.querySelector('[data-replay-caption]').getAttribute('data-seq'), String(k))
    assert.ok(seen.has(k), `seek to ${k} read the current post`)
    assert.ok(seen.size <= stride, `seek to ${k} read authors of ${seen.size} posts, expected at most ${stride}`)
  }
})
