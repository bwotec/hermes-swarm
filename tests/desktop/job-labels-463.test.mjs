// Every place the pane shows a Member shows its job first and its handle second: Members head,
// Transcript header, Board author, Overview team tile, Colony ant and Mentions node. The handle
// stays visible (or in the tooltip where the label is a short tile) and stays the key for scopes
// and search. Job words are English in both languages; the Lead keeps its localized role.
// Never pass a DOM node, document, or window as an operand to assert.*.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import { button, cleanup, click, fakeGateway, member, memberRow, openMembers, openPane, setup, textOf, type } from './harness.mjs'
import { openGraph, req } from './colony-port.mjs'

const cleanups = []
afterEach(async () => {
  await cleanup()
  for (const fn of cleanups.splice(0).reverse()) fn()
})

const coder = (name, overrides = {}) => member(name, { option_hint: 'code', ...overrides })

const oneCoder = () => ({
  members: [member('coordinator', { role: 'coordinator' }), coder('t153', { last_post_seq: 1 })],
  posts: [{ author: 't153', text: 'patch ready' }],
  plan: { goal: 'Ship', threads: [{ title: 'Lead tile', tasks: [{ title: 'Fix the lead tile', owner: 't153' }] }] },
})

const twoCoders = (killFirst) => ({
  members: [
    member('coordinator', { role: 'coordinator' }),
    coder('t153', killFirst ? { run_state: 'killed', status: 'done', killed_at: 1_800_000_100 } : {}),
    coder('t458'),
  ],
  posts: [
    { author: 't153', text: 'first coder post' },
    { author: 't458', text: 'second coder post' },
  ],
})

const headOf = (pane, name) => req(memberRow(pane, name), '[data-member-head]')
const handleOf = (pane, name) => textOf(req(headOf(pane, name), '[data-member-handle]'))
const jobOf = (pane, name) => textOf(req(headOf(pane, name), '[data-member-job]'))

for (const [language, lead] of [
  ['en', 'Coordinator'],
  ['pt-BR', 'Coordenador'],
]) {
  test(`Members head shows the job then the muted handle; the Lead keeps its role (${language})`, async () => {
    const { env, pane } = await openMembers({ language, swarm: oneCoder() })
    cleanups.push(() => env.unload())
    assert.equal(jobOf(pane, 't153'), 'Coder')
    assert.equal(handleOf(pane, 't153'), '@t153')
    assert.ok(textOf(headOf(pane, 't153')).startsWith('Coder @t153'), textOf(headOf(pane, 't153')))
    assert.equal(jobOf(pane, 'coordinator'), lead)
    assert.equal(handleOf(pane, 'coordinator'), '@coordinator')
  })

  test(`the Transcript header shows the job then the handle (${language})`, async () => {
    const { env, pane } = await openMembers({ language, swarm: oneCoder(), gateway: fakeGateway() })
    cleanups.push(() => env.unload())
    await click(req(memberRow(pane, 't153'), '[data-member-control="transcript"]'))
    await env.tick()
    const panel = req(pane, '[data-transcript="t153"]')
    assert.equal(textOf(req(panel, '[data-member-job]')), 'Coder')
    assert.equal(textOf(req(panel, '[data-member-handle]')), '@t153')
  })

  test(`the Board author reads job then handle (${language})`, async () => {
    const env = await setup({ language, swarms: [{ id: 'sw1', title: 'Ship', ...oneCoder() }] })
    cleanups.push(() => env.unload())
    const pane = await openPane(env)
    await click(button(pane, /Ship/))
    await env.tick()
    await click(button(pane, 'Board'))
    const author = req(pane, '[data-seq="1"] [data-post-author]')
    assert.equal(textOf(author), 'Coder @t153')
    assert.equal(textOf(req(author, '[data-post-handle]')), '@t153')
    assert.ok((author.getAttribute('title') ?? '').includes('@t153'))
  })

  test(`the Overview team tile shows the job with the handle in its tooltip (${language})`, async () => {
    const env = await setup({ language, swarms: [{ id: 'sw1', title: 'Ship', ...oneCoder() }] })
    cleanups.push(() => env.unload())
    const pane = await openPane(env)
    await click(button(pane, /Ship/))
    await env.tick()
    const label = req(pane, '[data-team-tile="t153"] [data-team-job]')
    assert.equal(textOf(label), 'Coder')
    assert.equal(label.getAttribute('title'), '@t153')
    // The SDK tip over the whole tile (hovering the ant) leads with job and handle, then rule and run.
    const tip = req(pane, '[data-team-tile="t153"]').closest('[data-tip]')?.dataset.tip ?? ''
    const rule = language === 'pt-BR' ? 'Regra: run_state == running' : 'Rule: run_state == running'
    assert.ok(tip.startsWith(`Coder · @t153 · ${rule}`), tip)
  })

  test(`the Colony ant label is the job and its tooltip is job · handle · task · state (${language})`, async () => {
    const { pane } = await openGraph(oneCoder(), cleanups, { language, width: 876 })
    const ant = req(pane, '[data-colony-ant="t153"]')
    assert.equal(textOf(req(ant, '[data-colony-handle="t153"]')), 'Coder')
    const tip = ant.getAttribute('title') ?? ''
    assert.ok(tip.startsWith('Coder · @t153 · Fix the lead tile · '), tip)
    const leadTip = req(pane, '[data-colony-ant="coordinator"]').getAttribute('title') ?? ''
    assert.ok(leadTip.startsWith(`${lead} · @coordinator`), leadTip)
  })

  test(`a Mentions node shows the job with the handle in its tooltip (${language})`, async () => {
    const { pane } = await openGraph(oneCoder(), cleanups, { language })
    await click(req(pane, '[data-graph-view="mentions"]'))
    const node = req(pane, '[data-mentions-node="t153"]')
    assert.equal(textOf(node), 'Coder')
    // The state and the counts after it are tested in mentions-hover-631.test.mjs.
    const tip = node.getAttribute('title') ?? ''
    assert.ok(tip.startsWith('Coder · @t153 · '), tip)
  })
}

for (const language of ['en', 'pt-BR']) {
  test(`Overview owner chips in Running, Plan thread and Progress rows read job then muted handle (${language})`, async () => {
    const swarm = oneCoder()
    swarm.members.push(member('r1', { option_hint: 'review', run_state: 'planned', status: 'queued' }))
    swarm.plan.threads[0].tasks.push({ title: 'Review the tile', owner: 'r1' })
    const env = await setup({ language, swarms: [{ id: 'sw1', title: 'Ship', ...swarm }] })
    cleanups.push(() => env.unload())
    const pane = await openPane(env)
    await click(button(pane, /Ship/))
    await env.tick()
    const thread = req(pane, '[data-thread-card="thread-0"]')
    if (req(thread, 'button[aria-expanded]').getAttribute('aria-expanded') !== 'true') {
      await click(req(thread, 'button[aria-expanded]'))
    }
    const scopes = [
      ['running', req(pane, '[data-running-row]'), 't153', 'Coder'],
      ['thread', req(pane, '[data-thread-card="thread-0"]'), 't153', 'Coder'],
      ['thread', req(pane, '[data-thread-card="thread-0"]'), 'r1', 'Reviewer'],
    ]
    const progress = req(pane, '[data-overview-section="progress"]')
    await click(req(progress, 'button[aria-expanded]'))
    scopes.push(['progress', progress, 'r1', 'Reviewer'])
    for (const [where, scope, name, job] of scopes) {
      const chip = scope.querySelector(`[data-owner-chip="${name}"]`)
      assert.equal(chip !== null, true, `${where} has the owner chip of ${name}`)
      assert.equal(textOf(chip), `${job} @${name}`, where)
      assert.equal(textOf(req(chip, '[data-owner-handle]')), `@${name}`, where)
      assert.equal(chip.querySelector('[data-tip]')?.dataset.tip ?? '', `${job} · @${name}`, where)
    }
  })

  test(`the Colony card row and cell tooltip read job then handle (${language})`, async () => {
    const { pane } = await openGraph(oneCoder(), cleanups, { language, width: 876 })
    const tip = req(pane, '[data-colony-cell="job:Coder"] title').textContent
    assert.ok(tip.includes('Coder @t153'), tip)
    await click(req(pane, '[data-colony-cell-btn="job:Coder"]'))
    const row = req(pane, '[data-colony-card-row="t153"]')
    assert.equal(textOf(req(row, '[data-colony-card-job]')), 'Coder')
    assert.equal(textOf(req(row, '[data-colony-card-handle]')), '@t153')
  })
}

test('two code workers read Coder 1 and Coder 2, and killing one does not renumber the other', async () => {
  for (const killFirst of [false, true]) {
    const { env, pane } = await openMembers({ swarm: twoCoders(killFirst) })
    if (killFirst) {
      await click(req(pane, '[data-member-group="retired"] button[aria-expanded]'))
    }
    assert.equal(jobOf(pane, 't153'), 'Coder 1', `killFirst=${killFirst}`)
    assert.equal(jobOf(pane, 't458'), 'Coder 2', `killFirst=${killFirst}`)
    await cleanup()
    env.unload()
  }
})

test('Members search matches the job label and a numbered label picks one Member', async () => {
  const { env, pane } = await openMembers({ swarm: twoCoders(false) })
  cleanups.push(() => env.unload())
  const input = req(pane, '[data-members-search] input')
  const rows = () => [...pane.querySelectorAll('[data-member-row]')].map((el) => el.getAttribute('data-member-row'))
  await type(input, 'coder')
  assert.deepEqual(rows(), ['t153', 't458'])
  await type(input, 'Coder 2')
  assert.deepEqual(rows(), ['t458'])
})

test('scoping the Board to a Member still filters by its handle', async () => {
  const { env, pane } = await openMembers({ swarm: twoCoders(false) })
  cleanups.push(() => env.unload())
  await click(req(memberRow(pane, 't458'), '[data-member-control="posts"]'))
  await env.tick()
  const authors = [...pane.querySelectorAll('[data-board-feed] [data-post-author]')].map((el) => textOf(el))
  assert.deepEqual(authors, ['Coder 2 @t458'])
})
