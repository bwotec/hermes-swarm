// Mentions node buttons name the Member states the graph only draws: retired, posted without a Mention.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import { req as requireEl } from './colony-port.mjs'
import { button, cleanup, click, member, openPane, setup, showRetired } from './harness.mjs'

const T = 1_800_000_000
const cleanups = []
afterEach(async () => { await cleanup(); for (const fn of cleanups.splice(0).reverse()) fn() })

async function openMentions(language) {
  const members = [
    member('coordinator', { role: 'coordinator' }),
    member('impl-1'),
    member('silent-1'),
    member('old-1', { status: 'done', run_state: 'killed', killed_at: T + 50 }),
    member('old-2', { status: 'done', run_state: 'killed', killed_at: T + 50 }),
  ]
  const posts = [
    { author: 'coordinator', text: '@impl-1 start' },
    { author: 'impl-1', text: 'plain update', mentions: [], mention_all: false },
    { author: 'old-1', text: '@coordinator wrapped' },
    { author: 'old-2', text: 'plain goodbye', mentions: [], mention_all: false },
  ]
  const env = await setup({ language, swarms: [{ id: 'sw1', title: 'Ship', members, posts }] })
  cleanups.push(() => env.unload())
  const pane = await openPane(env)
  await click(button(pane, /Ship/)); await env.tick(); await click(button(pane, language === 'pt-BR' ? 'Grafo' : 'Graph'))
  await showRetired(pane)
  await click(requireEl(pane, '[data-graph-view="mentions"]'))
  return pane
}

const labelOf = (pane, name) => requireEl(pane, `[data-mentions-node="${name}"]`).getAttribute('aria-label')
const NAMES = ['coordinator', 'impl-1', 'silent-1', 'old-1', 'old-2']

test('196: English node names say retired and posted without a Mention; every Member keeps job and handle and says what opens', async () => {
  const pane = await openMentions('en')
  assert.deepEqual(NAMES.map((name) => labelOf(pane, name)), [
    'Coordinator @coordinator',
    'Worker 1 @impl-1, posted without a Mention, opens the transcript',
    'Worker 2 @silent-1, opens the transcript',
    'Worker 3 @old-1, retired, opens the transcript',
    'Worker 4 @old-2, retired, posted without a Mention, opens the transcript',
  ])
})

test('196: Brazilian Portuguese node names say encerrado and postou sem menção', async () => {
  const pane = await openMentions('pt-BR')
  assert.deepEqual(NAMES.map((name) => labelOf(pane, name)), [
    'Coordenador @coordinator',
    'Worker 1 @impl-1, postou sem menção, abre a transcrição',
    'Worker 2 @silent-1, abre a transcrição',
    'Worker 3 @old-1, encerrado, abre a transcrição',
    'Worker 4 @old-2, encerrado, postou sem menção, abre a transcrição',
  ])
})
