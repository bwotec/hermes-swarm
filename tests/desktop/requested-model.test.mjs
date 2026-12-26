// A model name that the newest Run did not confirm has the word "requested" beside it, and the hover says where the
// name came from. No Run takes a confirmation, a name or an effort from the one before.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import { absent, cleanup, click, member, memberRow, run, textOf, type } from './harness.mjs'
import { openRouteMembers } from './members-route.mjs'

afterEach(cleanup)

const ASKED = 'claude-opus-5-5[1m]'
const OTHER = 'gpt-6.3-astra'
const WORD = { en: 'requested', 'pt-BR': 'solicitado' }

/** Members of one Swarm where `coder-1` had these Runs, oldest first. A Run without `models` is one of an older engine. */
const openWith = (runs, language = 'en') =>
  openRouteMembers({
    language,
    swarm: {
      members: [member('coordinator', { role: 'coordinator' }), member('coder-1', { subagent_id: 'sa-1' })],
      runs: runs.map((facts) => run('coder-1', { subagent_id: 'sa-1', models: undefined, ...facts })),
    },
  })
const modelOf = (pane) => memberRow(pane, 'coder-1').querySelector('[data-member-model]')
const unknownOf = (pane) => memberRow(pane, 'coder-1').querySelector('[data-member-model-unknown]')
const hoverOf = (pane) => modelOf(pane).closest('[data-tip]').getAttribute('data-tip')
const seen = (pane) => [textOf(modelOf(pane)), hoverOf(pane)]

for (const [language, hover, unknown] of [
  ['en', `The Lead asked for ${ASKED}, with no confirmation on record`, `There is no record of where the name ${ASKED} came from`],
  ['pt-BR', `O Lead pediu ${ASKED}, sem confirmação registrada`, `Não há registro de onde veio o nome ${ASKED}`],
]) {
  test(`${language}: a name that was only asked for has the word`, async () => {
    const { pane } = await openWith([{ model: ASKED, models: { requested: ASKED } }], language)
    assert.deepEqual(seen(pane), [`${ASKED} ${WORD[language]}`, hover])
  })

  for (const source of ['planned', 'chosen_by_host']) {
    test(`${language}: a name that is ${source} has the word before any request`, async () => {
      const { pane } = await openWith([{ model: null, models: { [source]: ASKED } }], language)
      assert.deepEqual(seen(pane), [`${ASKED} ${WORD[language]}`, hover])
    })
  }

  test(`${language}: a running Member of which nothing is known says so`, async () => {
    const { pane } = await openWith([{ model: null }], language)
    assert.equal(textOf(unknownOf(pane)), language === 'en' ? 'Model: unknown' : 'Modelo: desconhecido')
    assert.equal(absent(memberRow(pane, 'coder-1'), '[data-member-model]'), true)
  })

  test(`${language}: an older engine does not say who named the model, so the word is there and the hover names nobody`, async () => {
    const { pane } = await openWith([{ model: ASKED, provider: 'p-one', reasoning_effort: 'high' }], language)
    const [provider, effort] = language === 'en' ? ['Provider', 'Effort'] : ['Provedor', 'Esforço']
    assert.deepEqual(seen(pane), [`${ASKED} ${WORD[language]}`, `${unknown} · ${provider}: p-one · ${effort}: high`])
  })
}

for (const [language, same, another, apart, named, asked] of [
  [
    'en',
    `Hermes reported ${ASKED}`,
    `The Lead asked for ${ASKED}, and Hermes reported ${OTHER}`,
    `Hermes reported ${ASKED}, and a provider's answer named opus-2026`,
    "The provider's answer named opus-2026",
    'The Lead asked for opus-2026, with no confirmation on record',
  ],
  [
    'pt-BR',
    `O Hermes informou ${ASKED}`,
    `O Lead pediu ${ASKED}, e o Hermes informou ${OTHER}`,
    `O Hermes informou ${ASKED}, e uma resposta do provedor citou opus-2026`,
    'A resposta do provedor citou opus-2026',
    'O Lead pediu opus-2026, sem confirmação registrada',
  ],
]) {
  for (const [title, models, expected] of [
    ['the host reported the one asked for', { requested: ASKED, reported_by_host: ASKED }, [ASKED, same]],
    ['the host reported another one', { requested: ASKED, reported_by_host: OTHER }, [OTHER, another]],
    [
      'the provider named the one before the change',
      { requested: ASKED, reported_by_host: OTHER, reported_by_host_first: ASKED, named_by_provider: 'opus-2026' },
      [OTHER, another],
    ],
    [
      'the host came back to the one asked for, and the provider had named the other',
      { requested: ASKED, reported_by_host: ASKED, reported_by_host_first: OTHER, named_by_provider: 'gpt-2026' },
      [ASKED, same],
    ],
    ['the host reported another one than the plan', { planned: ASKED, reported_by_host: OTHER }, [OTHER, another]],
    ['the host reported another one than it chose', { chosen_by_host: ASKED, reported_by_host: OTHER }, [OTHER, another]],
    ['nobody recorded the request', { reported_by_host: ASKED }, [ASKED, same]],
    ['the provider gave the same name', { requested: ASKED, reported_by_host: ASKED, named_by_provider: ASKED }, [ASKED, same]],
    // The same facts are left when the host went to another model and came back, so the name may belong to that one.
    [
      'the provider gave a name of its own',
      { requested: ASKED, reported_by_host: ASKED, named_by_provider: 'opus-2026' },
      [ASKED, apart],
    ],
    ['only the provider gave a name', { requested: ASKED, named_by_provider: 'opus-2026' }, ['opus-2026', named]],
  ]) {
    test(`${language}: no word when ${title}`, async () => {
      const { pane } = await openWith([{ model: ASKED, models }], language)
      assert.deepEqual(seen(pane), expected)
    })
  }

  for (const [title, earlier] of [
    ['only the provider had named', { reported_by_host: ASKED, named_by_provider: 'opus-2026' }],
    ['only the provider had named, before another name', { named_by_provider: 'gpt-2026', named_by_provider_first: 'opus-2026' }],
    ['the host had reported, before another name', { reported_by_host: ASKED, reported_by_host_first: 'opus-2026' }],
    ['the host had reported', { reported_by_host: 'opus-2026' }],
  ]) {
    test(`${language}: a new Run asks for a name that ${title}: that confirms nothing for the new Run`, async () => {
      const runs = [earlier, {}].map((models) => ({ model: 'opus-2026', models: { requested: 'opus-2026', ...models } }))
      const { pane } = await openWith(runs, language)
      assert.deepEqual(seen(pane), [`opus-2026 ${WORD[language]}`, asked])
    })
  }
}

const CONFIRMED = { model: ASKED, models: { requested: ASKED, reported_by_host: ASKED } }

test('a new Run of a Member has the word again until its own answer', async () => {
  const { pane } = await openWith([CONFIRMED, { model: ASKED, models: { requested: ASKED } }])
  assert.deepEqual(seen(pane), [`${ASKED} requested`, `The Lead asked for ${ASKED}, with no confirmation on record`])
})

test('a new Run without a name takes neither the model nor the effort of the one before', async () => {
  const { pane } = await openWith([{ ...CONFIRMED, reasoning_effort: 'high' }, { model: null }])
  assert.equal(textOf(unknownOf(pane)), 'Model: unknown')
  assert.equal(absent(memberRow(pane, 'coder-1'), '[data-member-model]'), true)
  assert.equal(absent(memberRow(pane, 'coder-1'), '[data-member-effort]'), true)
})

test('only a Member at work says that its model is unknown', async () => {
  const at = async (runs, spec = {}, state = 'active') => {
    const { pane } = await openRouteMembers({
      swarm: { state, members: [member('coordinator', { role: 'coordinator' }), member('coder-1', { subagent_id: 'sa-1', ...spec })], runs },
    })
    const retired = pane.querySelector('[data-member-group="retired"] button[aria-expanded="false"]')
    if (retired) await click(retired)
    return absent(memberRow(pane, 'coder-1'), '[data-member-model-unknown]')
  }
  const open = [run('coder-1', { subagent_id: 'sa-1', model: null })]
  assert.equal(await at(open), false)
  await cleanup()
  assert.equal(await at([], { run_state: 'planned', subagent_id: null }), true, 'not started')
  await cleanup()
  assert.equal(await at([run('coder-1', { subagent_id: 'sa-1', model: null, ended_at: 1_800_000_100 })], { run_state: 'stopped' }), true, 'stopped')
  await cleanup()
  assert.equal(await at(open, { run_state: 'killed', killed_at: 1_800_000_100 }), true, 'retired')
  await cleanup()
  assert.equal(await at(open, {}, 'closed'), true, 'in a Swarm that ended')
  await cleanup()
  assert.equal(await at([run('coder-1', { subagent_id: 'sa-1' })]), true, 'an engine that says nothing about models')
})

test('a new Run that was asked for a different model has the word until that model is reported', async () => {
  const { pane } = await openWith([CONFIRMED, { model: OTHER, models: { requested: OTHER } }])
  assert.equal(textOf(modelOf(pane)), `${OTHER} requested`)
})

test('provider and effort were recorded with the request, so another reported model does not get them', async () => {
  const facts = { model: ASKED, provider: 'p-one', reasoning_effort: 'high' }
  const { pane } = await openWith([{ ...facts, models: { requested: ASKED, reported_by_host: OTHER } }])
  assert.deepEqual(seen(pane), [OTHER, `The Lead asked for ${ASKED}, and Hermes reported ${OTHER}`])
  assert.equal(absent(memberRow(pane, 'coder-1'), '[data-member-effort]'), true)
})

test('the search finds a Member by the name in its row', async () => {
  const { pane } = await openWith([{ model: ASKED, models: { requested: ASKED, reported_by_host: OTHER } }])
  const search = pane.querySelector('[data-members-search] input')
  await type(search, OTHER)
  assert.equal(absent(pane, '[data-member-row="coder-1"]'), false)
  await type(search, 'opus')
  assert.equal(absent(pane, '[data-member-row="coder-1"]'), true)
})

test('the Lead has no Run, so no setting ever fills in its model', async () => {
  const { pane } = await openWith([CONFIRMED])
  assert.equal(absent(memberRow(pane, 'coordinator'), '[data-member-model]'), true)
})
