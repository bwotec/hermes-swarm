// How old the export in the Raw tab is: its time, revision and last post on both parts, the sentence when the
// Swarm has moved on, and Refresh as the only thing that reads it again.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'
import { pathToFileURL } from 'node:url'

import { PLUGIN_PATH, absent, act, button, cleanup, click, member, openPane, settle, setup, textOf } from './harness.mjs'

const { formatFullTime } = await import(pathToFileURL(PLUGIN_PATH).href)
afterEach(cleanup)

const RAW = '/swarms/sw1/raw'
const WORDS = {
  en: {
    line: (time, rev, seq) => `Read ${time} · revision ${rev} · last post #${seq}.`,
    old: 'The Swarm has changed since then. Refresh to read it again.',
    refresh: 'Refresh',
    copy: 'Copy JSON (private)',
    private: 'This JSON is private: it holds every post, name and path.',
    section: 'Copy',
    copied: 'Copied the JSON to the clipboard.',
    copiedOld: 'Copied an old JSON to the clipboard: the Swarm has changed since it was read.',
  },
  'pt-BR': {
    line: (time, rev, seq) => `Lido em ${time} · revisão ${rev} · último post #${seq}.`,
    old: 'O Swarm mudou depois disso. Atualize para ler de novo.',
    refresh: 'Atualizar',
    copy: 'Copiar JSON (privado)',
    private: 'Este JSON é privado: ele tem todos os posts, nomes e caminhos.',
    section: 'Copiar',
    copied: 'JSON copiado para a área de transferência.',
    copiedOld: 'JSON antigo copiado para a área de transferência: o Swarm mudou depois da leitura.',
  },
}
const PARTS = ['history', 'json']

const age = (pane) => textOf(pane.querySelector('[data-raw-age]'))
const old = (pane) => textOf(pane.querySelector('[data-raw-old]'))
const notice = (pane) => textOf(pane.querySelector('[data-pane-notice]'))
const show = (pane, part) => click(pane.querySelector(`[data-raw-segment="${part}"]`))
const rawReads = (env) => env.paths().filter((path) => path === RAW).length

/** The Raw tab of a Swarm with two posts at revision 1; each export says when it was made, 60 s after the last. */
async function openRaw(language = 'en') {
  const env = await setup({ language, swarms: [{ id: 'sw1', title: 'Ship', members: [member('impl-1')], posts: [{ text: 'one' }, { text: 'two' }] }] })
  const { handle } = env.backend
  let at = 1_800_000_840
  env.backend.handle = (path, opts) => (path === RAW ? { ...handle(path, opts), exported_at: (at += 60) } : handle(path, opts))
  const pane = await openPane(env)
  await click(pane.querySelector('[data-swarm-row="sw1"]'))
  await env.tick()
  await click(pane.querySelector('[data-tab="history"]'))
  await env.tick()
  return { env, pane }
}

for (const [language, words] of Object.entries(WORDS)) {
  test(`${language}: both parts show the time, the revision and the last post, and say when the Swarm has changed`, async () => {
    const { env, pane } = await openRaw(language)
    const time = formatFullTime(1_800_000_900, language)
    for (const part of PARTS) {
      await show(pane, part)
      assert.equal(age(pane), words.line(time, 1, 2), part)
      assert.equal(old(pane), '', `${part}: nothing changed yet`)
    }
    env.backend.addPost('sw1', { text: 'three' })
    await env.tick()
    await env.tick()
    for (const part of PARTS) {
      await show(pane, part)
      assert.equal(age(pane), words.line(time, 1, 2), `${part}: still the facts of the export on screen`)
      assert.equal(old(pane), words.old, part)
    }
    assert.equal(rawReads(env), 1, 'nothing read the export again')
  })

  test(`${language}: Refresh on each part reads the export again`, async () => {
    const { env, pane } = await openRaw(language)
    for (const [index, part] of PARTS.entries()) {
      await show(pane, part)
      env.backend.addPost('sw1', { text: 'more' })
      await env.tick()
      assert.equal(old(pane), words.old)
      env.clearCalls()
      await click(button(pane, words.refresh))
      assert.deepEqual(env.paths(), [RAW], part)
      assert.equal(age(pane), words.line(formatFullTime(1_800_000_960 + 60 * index, language), 2 + index, 3 + index))
      assert.equal(old(pane), '')
      assert.equal(pane.querySelector(`[data-raw-segment="${part}"]`).getAttribute('aria-pressed'), 'true', 'the same part stays open')
    }
  })

  test(`${language}: copying an old export says that it is old, for the whole and for a section`, async () => {
    const { env, pane } = await openRaw(language)
    await show(pane, 'json')
    assert.equal(textOf(pane.querySelector('[data-raw-private]')), words.private, 'said once, above the sections too')
    const copies = () => [button(pane, words.copy), pane.querySelector('[data-raw-section="board"] button')]
    for (const copy of copies()) {
      await click(copy)
      assert.equal(notice(pane), words.copied)
    }
    env.backend.addPost('sw1', { text: 'three' })
    await env.tick()
    for (const copy of copies()) {
      await click(copy)
      assert.equal(notice(pane), words.copiedOld)
    }
    assert.equal(JSON.parse(env.fake.clipboard.at(-1)).messages.length, 2, 'the copy is the export on screen')
  })
}

test('a change without a new post counts too', async () => {
  const { env, pane } = await openRaw()
  env.backend.setMembers('sw1', [member('impl-1'), member('impl-2')])
  await env.tick()
  assert.equal(old(pane), WORDS.en.old)
})

test('an export that is newer than the last poll is not called old', async () => {
  const { env, pane } = await openRaw()
  env.backend.addPost('sw1', { text: 'three' })
  await click(button(pane, 'Refresh'))
  assert.match(age(pane), /revision 2 · last post #3\.$/)
  assert.equal(old(pane), '')
})

test('a failed refresh keeps the last export with its own time, and still says that it is old', async () => {
  const { env, pane } = await openRaw()
  await show(pane, 'json')
  const before = [age(pane), textOf(pane.querySelector('[data-raw-section="board"] pre'))]
  env.backend.addPost('sw1', { text: 'three' })
  await env.tick()
  env.backend.failNext = Object.assign(new Error('503'), { status: 503, body: { detail: { code: 'db_unavailable' } } })
  await click(button(pane, 'Refresh'))
  assert.match(textOf(pane.querySelector('[role="alert"]')), /busy or unavailable/)
  assert.deepEqual([age(pane), textOf(pane.querySelector('[data-raw-section="board"] pre'))], before)
  assert.equal(old(pane), WORDS.en.old)
})

test('a second press while the export is on its way does not ask again, so an older answer never wins', async () => {
  const { env, pane } = await openRaw()
  const { handle } = env.backend
  let answer
  env.backend.handle = (path, opts) => (path === RAW ? new Promise((resolve) => (answer = () => resolve(handle(path, opts)))) : handle(path, opts))
  env.clearCalls()
  await click(button(pane, 'Refresh'))
  await click(button(pane, 'Refresh'))
  assert.equal(rawReads(env), 1)
  await act(async () => answer())
  await settle()
  env.backend.handle = handle
  await click(button(pane, 'Refresh'))
  assert.equal(rawReads(env), 2, 'and it can be asked again afterwards')
})

test('an export without a Swarm record shows no age', async () => {
  const { env, pane } = await openRaw()
  const { handle } = env.backend
  env.backend.handle = (path, opts) => (path === RAW ? {} : handle(path, opts))
  await click(button(pane, 'Refresh'))
  assert.equal(absent(pane, '[data-raw-age]'), true)
})
