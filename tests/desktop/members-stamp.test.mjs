// Members row stamp: the stamp is the line right after `@name` and the state, left-aligned with
// the name on every width (Route · model · effort when recorded · N Runs · #seq), the provider stays in
// the model tooltip, the Lead row and a retired Member keep their content, and the ant avatar is
// vertically centred on the row's text block.
// jsdom has no layout engine, so the avatar centring is asserted from the style structure (the row is a
// flex row whose two children are the avatar tile and the text block, centred on the cross axis), not
// from measured geometry. Never pass a DOM node as actual or expected in any assertion.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import { absent, cleanup, click, member, memberRow, run, textOf } from './harness.mjs'
import { modelsHealth, openRouteMembers } from './members-route.mjs'

afterEach(cleanup)

const stampOf = (row) => row?.querySelector('[data-member-stamp]') ?? null
const headOf = (row) => row?.querySelector('[data-member-head]') ?? null

/** Item kinds of a stamp in DOM order, separators skipped. */
const stampKinds = (stamp) =>
  [...(stamp?.children ?? [])]
    .filter((el) => el.getAttribute('aria-hidden') !== 'true')
    .map((el) =>
      el.hasAttribute('data-member-route')
        ? 'route'
        : el.querySelector('[data-member-model]')
          ? 'model'
          : el.hasAttribute('data-member-effort')
            ? 'effort'
            : el.getAttribute('data-member-control') === 'last-post'
              ? 'seq'
              : 'runs',
    )

/** Whether the stamp is the line right after the head, as its own block, not pushed to the right. */
function stampLine(row) {
  const head = headOf(row)
  const stamp = stampOf(row)
  return {
    insideHead: Boolean(head && stamp && head.contains(stamp)),
    afterHead: head?.nextElementSibling === stamp && stamp !== null,
    sameColumnAsName: stamp?.parentElement === head?.parentElement,
    marginInlineStart: stamp?.style.marginInlineStart ?? null,
    marginLeft: stamp?.style.marginLeft ?? null,
    justifyContent: stamp?.style.justifyContent ?? null,
    textAlign: stamp?.style.textAlign ?? null,
    flexWrap: stamp?.style.flexWrap ?? null,
  }
}

const LEFT_LINE = {
  insideHead: false,
  afterHead: true,
  sameColumnAsName: true,
  marginInlineStart: '',
  marginLeft: '',
  justifyContent: '',
  textAlign: '',
  flexWrap: 'wrap',
}

const roster = () => [
  member('coordinator', { role: 'coordinator', run_state: 'running', status: 'working', last_post_seq: 2 }),
  member('scout', {
    option: 'general',
    subagent_id: 'sa-scout',
    dispatch_recorded: true,
    dispatch_option: 'general',
    last_post_seq: 4,
  }),
  member('plain', {
    option: 'general',
    subagent_id: 'sa-plain',
    dispatch_recorded: true,
    dispatch_option: 'general',
  }),
  member('gone', {
    run_state: 'killed',
    status: 'done',
    rule: 'killed_member',
    option: 'general',
    subagent_id: 'sa-gone',
    dispatch_recorded: true,
    dispatch_option: 'general',
    last_post_seq: 3,
  }),
]

const runs = () => [
  run('scout', {
    subagent_id: 'sa-scout',
    requested_option: 'general',
    model: 'model-alpha',
    provider: 'provider-one',
    reasoning_effort: 'high',
  }),
  run('plain', { subagent_id: 'sa-plain', requested_option: 'general', model: 'model-beta', provider: 'provider-two', reasoning_effort: null }),
  run('gone', { subagent_id: 'sa-gone', requested_option: 'general', ended_at: 1_800_000_090, end_status: 'killed' }),
]

const posts = () =>
  Array.from({ length: 4 }, (_, i) => ({ author: i === 3 ? 'scout' : i === 2 ? 'gone' : 'coordinator', text: `post ${i + 1}` }))

async function open(language, swarmRuns = runs()) {
  const health = modelsHealth('routes', { default_route: 'general', model_routes: true })
  return openRouteMembers({ language, health, swarm: { members: roster(), runs: swarmRuns, posts: posts() } })
}

/** The retired Member's Run with a recorded model and effort. */
const retiredRunsWithEffort = () =>
  runs().map((r) =>
    r.subagent_id === 'sa-gone' ? { ...r, model: 'model-gamma', provider: 'provider-three', reasoning_effort: 'high' } : r,
  )

for (const [language, route, provider, effort, retiredLabel] of [
  ['en', 'Route: general', 'Provider:', 'Effort:', 'Retired'],
  ['pt-BR', 'Rota: general', 'Provedor:', 'Esforço:', 'Encerrado'],
]) {
  test(`${language}: the stamp is the line after the name, left-aligned, in Route · model · effort · Runs · #seq order`, async () => {
    const { pane } = await open(language)
    const row = memberRow(pane, 'scout')
    assert.deepEqual(stampLine(row), LEFT_LINE)
    assert.deepEqual(stampKinds(stampOf(row)), ['route', 'model', 'effort', 'runs', 'seq'])
    assert.equal(textOf(stampOf(row)), `${route} · model-alpha · high · 1 Run · #4`)
    assert.equal(textOf(row.querySelector('[data-member-effort]')), 'high')
    // The provider stays in the model tooltip and never enters the stamp line.
    const tip = row.querySelector('[data-member-model]')?.closest('[data-tip]')?.getAttribute('data-tip') ?? null
    assert.equal(tip, `model-alpha · ${provider} provider-one · ${effort} high`)
    assert.equal(textOf(stampOf(row)).includes('provider-one'), false, 'provider is not in the stamp')
  })

  test(`${language}: a Run with no recorded effort leaves the effort item out`, async () => {
    const { pane } = await open(language)
    const row = memberRow(pane, 'plain')
    assert.deepEqual(stampLine(row), LEFT_LINE)
    assert.equal(absent(row, '[data-member-effort]'), true, 'no effort item')
    assert.deepEqual(stampKinds(stampOf(row)), ['route', 'model', 'runs'])
    assert.equal(textOf(stampOf(row)), `${route} · model-beta · 1 Run`)
  })

  test(`${language}: a retired Member keeps its content with the stamp on the line after the name`, async () => {
    const { pane } = await open(language)
    await click(pane.querySelector('[data-member-group="retired"] button[aria-expanded]'))
    const row = memberRow(pane, 'gone')
    assert.equal(row !== null, true, 'retired row shown')
    assert.deepEqual(stampLine(row), LEFT_LINE)
    assert.deepEqual(stampKinds(stampOf(row)), ['route', 'runs', 'seq'])
    assert.equal(textOf(stampOf(row)), `${route} · 1 Run · #3`)
    assert.equal(textOf(row.querySelector('[data-status]')), retiredLabel)
    assert.equal(row.querySelector('[data-ant]')?.getAttribute('data-ant-pose'), 'retired')
    assert.equal(absent(row, '[data-member-effort]'), true)
  })

  test(`${language}: a retired Member with a recorded effort keeps its stamp without the effort item`, async () => {
    const { pane } = await open(language, retiredRunsWithEffort())
    await click(pane.querySelector('[data-member-group="retired"] button[aria-expanded]'))
    const row = memberRow(pane, 'gone')
    assert.equal(row !== null, true, 'retired row shown')
    assert.equal(absent(row, '[data-member-effort]'), true, 'no effort item')
    assert.deepEqual(stampKinds(stampOf(row)), ['route', 'model', 'runs', 'seq'])
    assert.equal(textOf(stampOf(row)), `${route} · model-gamma · 1 Run · #3`)
    // The effort stays in the model tooltip.
    const tip = row.querySelector('[data-member-model]')?.closest('[data-tip]')?.getAttribute('data-tip') ?? null
    assert.equal(tip, `model-gamma · ${provider} provider-three · ${effort} high`)
  })
}

test('the Lead row keeps its content: no route, model or effort, #seq after the state in the head', async () => {
  const { pane } = await open('en')
  const lead = memberRow(pane, 'coordinator')
  const head = headOf(lead)
  for (const sel of ['[data-member-route]', '[data-member-model]', '[data-member-effort]']) {
    assert.equal(absent(lead, sel), true, `Lead omits ${sel}`)
  }
  // Lead content and its order relative to the name stay as on the base: name, state, then #seq in the head.
  assert.equal(textOf(head), '@coordinator Lead · Working #2')
  assert.deepEqual(stampKinds(stampOf(lead)), ['seq'])
  assert.equal(head.contains(stampOf(lead)), true, 'Lead #seq stays in the head line')
  assert.equal(head.nextElementSibling?.hasAttribute('data-member-stamp') ?? false, false, 'no stamp line under the Lead name')
  assert.equal(lead.querySelector('[data-member-control="last-post"]')?.getAttribute('aria-label'), 'Last post #2')
})

test('the ant avatar is vertically centred on the text block of every Member row', async () => {
  const { pane } = await open('en')
  for (const name of ['coordinator', 'scout', 'plain']) {
    const row = memberRow(pane, name)
    const kids = [...row.children]
    assert.equal(kids.length, 2, `${name}: avatar tile and text block only`)
    const [tile, body] = kids
    assert.equal(tile.querySelector('[data-ant]') !== null, true, `${name}: first child holds the ant and its mark`)
    assert.equal(body.contains(headOf(row)), true, `${name}: second child is the text block`)
    assert.deepEqual(
      [row.style.display, row.style.alignItems, tile.style.alignSelf, body.style.alignSelf],
      ['flex', 'center', '', ''],
      `${name}: row centres the avatar on the text block`,
    )
  }
})
