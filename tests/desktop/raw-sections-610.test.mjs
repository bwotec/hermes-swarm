// The Raw tab's swarm.json view in three sections, each with its own Copy, and the tab's one name.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import { absent, button, cleanup, click, member, openPane, run, setup, textOf } from './harness.mjs'

afterEach(cleanup)

const COPY = {
  en: { names: ['Swarm', 'Members', 'Board'], copy: 'Copy', copied: 'Copied the JSON to the clipboard.', failed: 'Could not reach the composer or the clipboard.' },
  'pt-BR': {
    names: ['Swarm', 'Membros', 'Board'],
    copy: 'Copiar',
    copied: 'JSON copiado para a área de transferência.',
    failed: 'Não foi possível acessar o composer nem a área de transferência.',
  },
}
/** The keys of the export, written out by hand from `_swarm_raw` in swarm_board/api/handlers.py. */
const KEYS = {
  swarm: ['audit_events', 'exported_at', 'id', 'plan', 'swarm'],
  members: ['cursors', 'members', 'runs'],
  board: ['messages'],
}

const spec = () => ({
  id: 'sw1',
  title: 'Ação 🐜',
  goal: 'Ship it',
  plan: { goal: 'Ship it', threads: [{ title: 'Release', tasks: [{ title: 'Build', owner: 'impl-1' }] }] },
  members: [member('impl-1'), member('impl-2')],
  runs: [run('impl-1')],
  posts: [{ text: 'hello "you" <b>' }, { text: 'second' }],
  audit: [{ id: 1, swarm_id: 'sw1', at: 1_800_000_010, actor: 'lead', action: 'swarm_created', detail: { members: 2 } }],
})

/** Open the swarm.json view; `extra` adds keys to the export that this pane does not know. */
async function openJson(language = 'en', extra = {}) {
  const env = await setup({ language, swarms: [spec()] })
  const { handle } = env.backend
  env.backend.handle = (path, opts) => (path === '/swarms/sw1/raw' ? { ...handle(path, opts), ...extra } : handle(path, opts))
  const pane = await openPane(env)
  await click(pane.querySelector('[data-swarm-row="sw1"]'))
  await env.tick()
  await click(pane.querySelector('[data-tab="history"]'))
  await env.tick()
  await click(pane.querySelector('[data-raw-segment="json"]'))
  return { env, pane, whole: env.backend.handle('/swarms/sw1/raw') }
}

const sections = (pane) => [...pane.querySelectorAll('[data-raw-section]')]
const copyOf = (section) => section.querySelector('button')

for (const [language, copy] of Object.entries(COPY)) {
  test(`${language}: three sections copy valid JSON, and the three copies together are the whole export`, async () => {
    const { env, pane, whole } = await openJson(language)
    assert.deepEqual(sections(pane).map((el) => el.dataset.rawSection), ['swarm', 'members', 'board'])
    assert.deepEqual(sections(pane).map((el) => textOf(el.querySelector('[role="heading"]'))), copy.names)
    const parts = []
    for (const section of sections(pane)) {
      const id = section.dataset.rawSection
      assert.equal(textOf(copyOf(section)), copy.copy, `${id}: button text`)
      await click(copyOf(section))
      const copied = env.fake.clipboard.at(-1)
      assert.equal(copied, section.querySelector('pre').textContent, `${id}: copies the text it shows`)
      const part = JSON.parse(copied)
      assert.deepEqual(Object.keys(part).sort(), KEYS[id], `${id}: its keys`)
      for (const key of KEYS[id]) assert.deepEqual(part[key], whole[key], `${id}: ${key}`)
      parts.push(part)
    }
    const keys = parts.flatMap((part) => Object.keys(part))
    assert.equal(new Set(keys).size, keys.length, 'no key is in two sections')
    assert.deepEqual(Object.assign({}, ...parts), whole)
    assert.equal(env.fake.clipboard.length, 3, 'one copy for each press')
  })

  test(`${language}: each Copy names its section, and says in text whether it worked`, async () => {
    const { env, pane } = await openJson(language)
    const notice = () => textOf(pane.querySelector('[data-pane-notice]'))
    assert.deepEqual(
      sections(pane).map((el) => copyOf(el).getAttribute('aria-label')),
      copy.names.map((name) => `${copy.copy} ${name}`),
    )
    for (const [index, section] of sections(pane).entries()) {
      assert.equal(section.getAttribute('aria-label'), copy.names[index], 'the section has the name of its heading')
      env.fake.clipboardFails = index === 1
      await click(copyOf(section))
      assert.equal(notice(), index === 1 ? copy.failed : copy.copied)
    }
    assert.equal(env.fake.clipboard.length, 2, 'the failed copy left nothing behind')
  })
}

test('a key the pane does not know stays in the copies, once', async () => {
  const { env, pane, whole } = await openJson('en', { later: { a: [1] } })
  for (const section of sections(pane)) await click(copyOf(section))
  const parts = env.fake.clipboard.map((text) => JSON.parse(text))
  assert.deepEqual(parts.map((part) => 'later' in part), [true, false, false])
  assert.deepEqual(Object.assign({}, ...parts), whole)
})

test('Copy JSON still copies the whole document', async () => {
  const { env, pane, whole } = await openJson()
  await click(button(pane, 'Copy JSON (private)'))
  assert.deepEqual(JSON.parse(env.fake.clipboard.at(-1)), whole)
})

test('the sections stay out of History', async () => {
  const { pane } = await openJson()
  await click(pane.querySelector('[data-raw-segment="history"]'))
  assert.equal(absent(pane, '[data-raw-section]'), true)
  assert.equal(pane.querySelectorAll('[data-audit-event]').length, 1)
})

test('the tab is called Raw in both languages, for the eye and for a screen reader', async () => {
  for (const language of Object.keys(COPY)) {
    const { pane } = await openJson(language)
    const tab = pane.querySelector('[data-tab="history"]')
    assert.equal(textOf(tab), 'Raw', language)
    assert.equal(tab.getAttribute('aria-label') ?? 'Raw', 'Raw', `${language}: accessible name`)
    const segments = pane.querySelector('[data-raw-segment]').closest('[role="group"]').getAttribute('aria-label')
    assert.equal(/\bRaw\b/.test(segments), true, `${language}: the group of views uses the tab's name, got ${segments}`)
    await cleanup()
  }
})
