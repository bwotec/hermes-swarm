// A count of 1 takes the singular, 0 and 2 the plural, in both languages, as rendered in the pane.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import { PLUGIN_PATH, button, cleanup, click, member, openPane, setup, textOf } from './harness.mjs'

afterEach(cleanup)

const { translate } = await import(new URL(`file://${PLUGIN_PATH}`).href)

const workers = (n, overrides = {}) => Array.from({ length: n }, (_, i) => member(`impl-${i + 1}`, overrides))

/** The Swarm list row of a Swarm with `n` Members. */
async function listRow(language, n) {
  const env = await setup({ language, swarms: [{ id: 'sw1', title: 'Ship', members: workers(n) }] })
  const pane = await openPane(env)
  return textOf(button(pane, /Ship/))
}

/** The Overview of a Swarm with `n` Members that need attention, `n` done, and one Member with `n` unread Mentions. */
async function overview(language, n) {
  const members = [
    ...workers(n, { status: 'needs_attention' }),
    ...Array.from({ length: n }, (_, i) => member(`scout-${i + 1}`, { status: 'done' })),
    member('reader', { unread_mentions: n }),
  ]
  const env = await setup({ language, swarms: [{ id: 'sw1', title: 'Ship', members }] })
  const pane = await openPane(env)
  await click(button(pane, /Ship/))
  await env.tick()
  return {
    counters: textOf(pane.querySelector('[data-overview-counters]')),
    reader: textOf(pane.querySelector('[data-team-tile="reader"]')),
  }
}

const cases = {
  en: { members: ['member', 'members'], attention: ['needs attention', 'need attention'], unread: ['unread mention', 'unread mentions'] },
  'pt-BR': {
    members: ['membro', 'membros'],
    attention: ['precisa de atenção', 'precisam de atenção'],
    done: ['concluído', 'concluídos'],
    unread: ['menção não lida', 'menções não lidas'],
  },
}

/** `text` holds `<n> <words>` as a whole phrase (so "1 member" does not match "1 members"). */
const assertPhrase = (text, n, words) =>
  assert.match(text, new RegExp(`(^|[^\\d])${n} ${words}(?![\\p{L}])`, 'u'), `"${n} ${words}" in: ${text}`)

for (const [language, forms] of Object.entries(cases)) {
  test(`${language}: the Member count in the Swarm list is singular for 1, plural for 0 and 2`, async () => {
    const [one, many] = forms.members
    assertPhrase(await listRow(language, 1), 1, one)
    await cleanup()
    assertPhrase(await listRow(language, 0), 0, many)
    await cleanup()
    assertPhrase(await listRow(language, 2), 2, many)
  })

  test(`${language}: the Overview status counts are singular for 1, plural for 0 and 2`, async () => {
    const one = await overview(language, 1)
    assertPhrase(one.counters, 1, forms.attention[0])
    await cleanup()
    const two = await overview(language, 2)
    assertPhrase(two.counters, 2, forms.attention[1])
    // Zero counts are hidden from the compact counters, so 0 (and count.done) are checked on the catalog templates.
    assertPhrase(translate(language, 'count.needs_attention', { n: 0 }), 0, forms.attention[1])
    if (forms.done) {
      assertPhrase(translate(language, 'count.done', { n: 1 }), 1, forms.done[0])
      assertPhrase(translate(language, 'count.done', { n: 0 }), 0, forms.done[1])
      assertPhrase(translate(language, 'count.done', { n: 2 }), 2, forms.done[1])
    }
  })

  test(`${language}: a Team tile's unread Mentions are singular for 1, plural for 2 (and 0)`, async () => {
    const [one, many] = forms.unread
    assertPhrase((await overview(language, 1)).reader, 1, one)
    await cleanup()
    assertPhrase((await overview(language, 2)).reader, 2, many)
    // A tile hides the line at 0 unread, so 0 is checked on the string the tile would use.
    assertPhrase(translate(language, 'member.unread', { n: 0 }), 0, many)
  })
}

test('a language without the singular form falls back like any missing key', async () => {
  const { MESSAGES } = await import(new URL(`file://${PLUGIN_PATH}`).href)
  const saved = MESSAGES['pt-BR']['list.members.one']
  delete MESSAGES['pt-BR']['list.members.one']
  try {
    assert.equal(translate('pt-BR', 'list.members', { n: 1 }), translate('en', 'list.members', { n: 1 }))
  } finally {
    MESSAGES['pt-BR']['list.members.one'] = saved
  }
  assert.equal(translate('fr', 'member.unread', { n: 1 }), '1 unread mention')
  assert.equal(translate('en', 'list.running', { n: 1 }), '1 running', 'a template without a singular form is unchanged')
})
