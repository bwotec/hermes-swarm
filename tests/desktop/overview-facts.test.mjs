// A stopped task reads Stopped (never Not started / Queued), a parked Member reads Standing by after a Run; the counts,
// the urgency order and "Copy to composer" know the new status; the fake serves the new facts.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { afterEach, test } from 'node:test'

import { REPO, button, cleanup, click, member, memberRow, openMembers, openPane, setup, textOf } from './harness.mjs'

afterEach(cleanup)

const stopped = member('impl-1', { run_state: 'stopped', status: 'idle', rule: 'run_ended', last_post_seq: 1, last_post_preview: 'half way' })
const neverStarted = member('impl-2', { run_state: 'planned', status: 'queued', rule: 'awaiting_start' })

async function overviewOf(members, { language, stall } = {}) {
  const env = await setup({ language, swarms: [{ id: 'sw1', title: 'Ship', members, posts: [{ author: 'impl-1', text: 'half way' }], ...(stall ? { stall } : {}) }] })
  const pane = await openPane(env)
  await click(button(pane, /Ship/))
  await env.tick()
  return { env, pane }
}

const badgeText = (root) => textOf(root.querySelector('[data-status]'))

for (const [language, words] of [
  [
    'en',
    {
      stopped: 'Stopped',
      parked: 'Standing by after a Run',
      queued: 'Queued',
      notStarted: 'Not started',
      tip: /^Rule: The last Run stopped and the latest post is not a \[done\] report · Run: stopped$/,
    },
  ],
  [
    'pt-BR',
    {
      stopped: 'Parado',
      parked: 'Em espera após um Run',
      queued: 'Na fila',
      notStarted: 'Não iniciado',
      tip: /^Regra: A última execução parou e a publicação mais recente não é um relatório \[done\] · Execução: parado$/,
    },
  ],
]) {
  test(`${language}: a stopped Member reads ${words.stopped} on the Overview with its rule as the tooltip; a never-started one sits under Up next`, async () => {
    const { pane } = await overviewOf([stopped, neverStarted], { language })
    const progress = pane.querySelector('[data-overview-section="progress"]')
    await click(progress.querySelector('button[aria-expanded]'))
    const stoppedBadge = progress.querySelector('[data-status="idle"]')
    assert.equal(stoppedBadge !== null, true)
    assert.equal(textOf(stoppedBadge), words.stopped)
    assert.equal(textOf(progress).includes(words.queued), false)
    assert.equal(textOf(progress).includes(words.notStarted), false)
    const tips = [...progress.querySelectorAll('[data-tip]')].map((el) => el.getAttribute('data-tip'))
    assert.equal(tips.some((tip) => words.tip.test(tip)), true)
    assert.equal(textOf(progress).includes('@impl-2'), true)
  })

  test(`${language}: the Members tab reads ${words.parked} for the stopped Member and ${words.notStarted} for the never-started one`, async () => {
    const { pane } = await openMembers({ language, swarm: { members: [stopped, neverStarted] } })
    assert.equal(badgeText(memberRow(pane, 'impl-1')), words.parked)
    assert.equal(badgeText(memberRow(pane, 'impl-2')), words.notStarted)
  })
}

test('the counts line includes the stopped Members, singular and plural, in both languages', async () => {
  const two = [stopped, member('impl-3', { run_state: 'stopped', status: 'idle', rule: 'run_ended' }), neverStarted]
  for (const [language, members, phrase] of [
    ['en', [stopped, neverStarted], /(^|\s)1 stopped(\s|$)/],
    ['en', two, /(^|\s)2 stopped(\s|$)/],
    ['pt-BR', [stopped, neverStarted], /(^|\s)1 parado(\s|$)/],
    ['pt-BR', two, /(^|\s)2 parados(\s|$)/],
  ]) {
    const { pane } = await overviewOf(members, { language })
    assert.match(textOf(pane.querySelector('[data-overview-counters]')), phrase, `${language} ${members.length}`)
    await cleanup()
  }
})

test('pt-BR: the Stall banner says "Swarm parado", so it does not read like a stopped Member', async () => {
  const stall = { stalled: true, reason: 'idle_unfinished_work', idle_seconds: 900, threshold_seconds: 600 }
  const { pane } = await overviewOf([stopped], { language: 'pt-BR', stall })
  assert.equal(textOf(pane.querySelector('[data-stall-banner] strong')), 'Swarm parado: nenhum Membro trabalhando')
})

test('pt-BR: the copied summary says "Swarm parado" for the Stall and "Parado" for a stopped Member', async () => {
  const stall = { stalled: true, reason: 'idle_unfinished_work', idle_seconds: 900, threshold_seconds: 600 }
  const { env, pane } = await overviewOf([stopped], { language: 'pt-BR', stall })
  await click(button(pane, 'Copiar para o composer'))
  const lines = env.fake.composerInserts[0].text.split('\n')
  assert.ok(lines.includes('Swarm parado: idle_unfinished_work.'), lines.join(' | '))
  assert.ok(lines.includes('@impl-1: Parado (regra: run_ended)'), lines.join(' | '))
})

test('Copy to composer counts the stopped Members and names each one', async () => {
  const { env, pane } = await overviewOf([stopped, neverStarted])
  await click(button(pane, 'Copy to composer'))
  const text = env.fake.composerInserts[0].text
  assert.match(text, /1 stopped/)
  assert.match(text, /^@impl-1: Stopped \(rule: run_ended\)$/m)
  assert.doesNotMatch(text, /@impl-2/)
})

// -- the fake serves what the backend serves ---------------------------------------------------

const projection = readFileSync(path.join(REPO, 'swarm_board', 'core', 'projection.py'), 'utf8')
/** The field names of a frozen dataclass in projection.py, in order. */
function dataclassFields(name) {
  const body = projection.split(`class ${name}:`)[1].split(/\n(?=\S)/)[0]
  return [...body.matchAll(/^ {4}(\w+): /gm)].map((m) => m[1])
}
const overviewStatuses = [...projection.match(/OVERVIEW_STATUSES[^=]*= \(([^)]*)\)/)[1].matchAll(/"(\w+)"/g)].map((m) => m[1])

// Fields that the engine keeps for itself; `_overview_dto` in api/handlers.py leaves them out of an ordinary row.
const NOT_SENT = ['done_ends_running', 'acting']

test('the fake detail answer serves every MemberOverview field and every Overview status count', async () => {
  const { env } = await overviewOf([stopped, neverStarted])
  const detailPath = env.paths().find((p) => /\/swarms\/sw1(\?|$)/.test(p))
  assert.ok(detailPath, 'the pane asked for the detail answer')
  const detail = await env.backend.handle(detailPath)
  const known = dataclassFields('MemberOverview')
  assert.deepEqual(NOT_SENT.filter((name) => !known.includes(name)), [])
  const fields = known.filter((name) => !NOT_SENT.includes(name))
  assert.ok(fields.includes('waiting_on') && fields.includes('last_post_preview'), fields.join(','))
  for (const row of detail.overview.members) assert.deepEqual(Object.keys(row), fields)
  assert.deepEqual(Object.keys(detail.overview.counts), overviewStatuses)
  assert.deepEqual(detail.overview.counts.idle, 1)
})
