// The card of a Colony cell counts what its cell counts, and nothing counts zero of zero. Never pass a DOM node,
// document or window to assert.*.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import { absent, cleanup, click, textOf, type } from './harness.mjs'
import { openGraph, req } from './colony-port.mjs'
import { LEAD, lead, person, small } from './graph-tasks.mjs'

const cleanups = []
const close = async () => { await cleanup(); for (const fn of cleanups.splice(0).reverse()) fn() }
afterEach(close)

const START = 1_800_000_000
const seek = (pane, k) => type(req(pane, '[data-replay-slider]'), String(k))
const toggle = (pane) => req(pane, '[data-mentions-toggle="hide-retired"]')
const labelIn = (pane, id) => req(pane, `[data-colony-label="${id}"]`)
/** Every place that says the count of cell `id`: the map, the name of its button, its tooltip and its card. */
async function counts(pane, id) {
  const button = req(pane, `[data-colony-cell-btn="${id}"]`)
  if (button.getAttribute('aria-pressed') !== 'true') await click(button)
  const line = labelIn(pane, id).querySelector('[data-colony-count]')
  const card = req(pane, `[data-colony-card="${id}"]`)
  const title = textOf(card.firstElementChild.firstElementChild)
  const head = textOf(card.firstElementChild)
  return {
    cell: line && textOf(line),
    name: textOf(button).split(' · ')[0],
    tip: textOf(req(pane, `[data-colony-cell="${id}"] > title`)).split(' · ')[1] ?? null,
    card: head.slice(title.length, -1).trim(), // between the title and the ✕
  }
}
/** What `counts` finds where all four places say `words`. */
const alike = (title, words) => ({ cell: words, name: `${title} (${words})`, tip: words, card: words })

const WORDS = {
  en: { coder: 'Coder', reviewer: 'Reviewer', live: (a, b) => `${a}/${b} live`, card: '1 of 2 done', tip: '1/2 done', one: '0 of 1 done', oneTip: '0/1 done', hub: 'Coordinator', needs: 'needs you' },
  'pt-BR': { coder: 'Coder', reviewer: 'Reviewer', live: (a, b) => `${a}/${b} ativos`, card: '1 de 2 concluídas', tip: '1/2 concluídas', one: '0 de 1 concluída', oneTip: '0/1 concluída', hub: 'Coordenador', needs: 'precisa de você' },
}
const crew = () => [lead(), person('coder-1', 'working'), person('coder-2', 'working'), person('rev-1', 'working')]
const go = [{ author: LEAD, text: 'go' }, { author: 'coder-1', text: `@${LEAD} here` }]

for (const [language, words] of Object.entries(WORDS)) {
  test(`${language}: the card of a job without tasks counts its live Members, like its cell`, async () => {
    for (const [what, plan] of [
      ['no Plan', {}],
      ['a Plan without owners', { tasks: [{ title: 'Export', status: 'done' }, { title: 'Import' }] }],
    ]) {
      const { pane } = await openGraph({ members: crew(), posts: go, plan }, cleanups, { language })
      for (const k of ['live', 0, 1, 2]) {
        if (k !== 'live') await seek(pane, k)
        assert.deepEqual(await counts(pane, 'job:Coder'), alike(words.coder, words.live(2, 2)), `${what}, ${k}`)
      }
      await close()
    }
  })

  test(`${language}: the card of a job with tasks says how many are done`, async () => {
    const plan = { tasks: [{ title: 'Export', owner: 'coder-1' }, { title: 'Import', owner: 'coder-2' }, { title: 'Read it', owner: 'rev-1' }] }
    const { pane } = await openGraph({ members: [lead(), person('coder-1', 'accepted'), ...crew().slice(2)], posts: go, plan }, cleanups, { language })
    assert.deepEqual(await counts(pane, 'job:Coder'), { cell: '1/2', name: `${words.coder} (1/2)`, tip: words.tip, card: words.card })
    assert.deepEqual(await counts(pane, 'job:Reviewer'), { cell: '0/1', name: `${words.reviewer} (0/1)`, tip: words.oneTip, card: words.one })
  })

  test(`${language}: with the Lead alone nothing counts zero of zero, and it can still need you`, async () => {
    const stall = { stalled: true, reason: 'no_activity', next_actor: LEAD, needs_you: true, idle_seconds: 900, threshold_seconds: 600 }
    for (const [what, more, cell, tip] of [['at work', {}, null, words.hub], ['waiting', { stall }, words.needs, `${words.hub} · ${words.needs}`]]) {
      for (const width of [380, 876]) {
        const { pane } = await openGraph({ members: [lead()], posts: [{ author: LEAD, text: 'go' }], ...more }, cleanups, { language, width })
        const { name, card, cell: line } = await counts(pane, 'hub')
        assert.deepEqual([line, name, textOf(req(pane, '[data-colony-cell="hub"] > title')), card], [cell, words.hub, tip, ''], `${what}, ${width} px`)
        assert.equal(textOf(labelIn(pane, 'hub').querySelector('[data-colony-title]')), words.hub, 'the title stays')
        for (const k of [0, 1]) {
          await seek(pane, k)
          assert.deepEqual(await counts(pane, 'hub'), { cell: null, name: words.hub, tip: null, card: '' }, `${what}, ${width} px, post ${k}`)
        }
        await close()
      }
    }
  })
}

test('Replay before anybody joined counts nothing, with the map by job and by task', async () => {
  // Each pair joins with a post of its own, so the Lead is alone at first.
  const at = (name, second) => person(name, 'working', { created_at: START + second })
  const swarm = {
    members: [lead(), at('coder-1', 3), at('rev-1', 3), at('coder-2', 4), at('rev-2', 4)],
    member_groups: [{ title: 'Export', members: ['coder-1', 'rev-1'] }, { title: 'Import', members: ['coder-2', 'rev-2'] }],
    posts: [{ author: LEAD, text: 'plan' }, { author: LEAD, text: 'think' }, { author: LEAD, text: '@coder-1 @rev-1 go' }, { author: LEAD, text: '@coder-2 @rev-2 go' }],
    plan: { tasks: [{ title: 'Export', owner: 'coder-1' }] },
  }
  const { pane } = await openGraph(swarm, cleanups)
  for (const byTask of [false, true]) {
    if (byTask) await click(req(pane, '[data-graph-by-task] input'))
    for (const k of [0, 1, 2]) {
      await seek(pane, k)
      assert.deepEqual(await counts(pane, 'hub'), { cell: null, name: 'Coordinator', tip: null, card: '' }, `post ${k}, by ${byTask ? 'task' : 'job'}`)
    }
    assert.equal(/\b0(\/| of )0\b/.test(req(pane, '[data-graph-tab]').textContent), false)
  }
})

test('with and without Hide retired the cell and its card count everybody who joined, also in Replay', async () => {
  const members = [lead(), person('coder-1', 'working'), person('coder-2', 'working'), person('coder-3', 'retired', { killed_at: START + 2 })]
  const { pane } = await openGraph({ members, posts: [...go, { author: LEAD, text: 'go on' }] }, cleanups)
  for (const [k, live] of [['live', 2], [1, 3], [3, 2]]) {
    if (k !== 'live') await seek(pane, k)
    for (const isHidden of ['true', 'false']) {
      if (toggle(pane).getAttribute('aria-checked') !== isHidden) await click(toggle(pane))
      assert.deepEqual(await counts(pane, 'job:Coder'), alike('Coder', `${live}/3 live`), `${k}, hidden ${isHidden}`)
    }
  }
})

test('the card of a Group keeps its own words, with and without Hide retired', async () => {
  const { pane } = await openGraph(small(), cleanups)
  await click(req(pane, '[data-graph-by-task] input'))
  for (const isHidden of ['false', 'true']) {
    if (toggle(pane).getAttribute('aria-checked') !== isHidden) await click(toggle(pane))
    const { cell, name, card } = await counts(pane, 'task:coder-1')
    assert.deepEqual([cell, name, card], ['2 running', 'Read the new format (2 running', '2 running · 1 retired'], `hidden ${isHidden}`)
    const none = await counts(pane, 'tasks:none')
    assert.deepEqual([none.name, none.card], ['No Group (1 Member)', '1 Member'])
  }
  assert.equal(absent(pane, '[data-colony-card="hub"]'), true)
})
