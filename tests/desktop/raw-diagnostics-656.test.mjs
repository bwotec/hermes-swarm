// "Copy diagnostics" in the Raw tab: a short English text built from named fields, with no private text in it,
// that can be copied whatever the pane could read.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import { act, button, click, hasButton, member, run, settle, textOf } from './harness.mjs'
import { decision, serveDecisions } from './decisions-backend.mjs'
import { httpErr, openSwarm, req, teardown } from './seq-jump.mjs'

afterEach(teardown)

const WORDS = {
  en: { copy: 'Copy diagnostics', copied: 'Copied the diagnostics to the clipboard. They hold no private text.' },
  'pt-BR': { copy: 'Copiar diagnóstico', copied: 'Diagnóstico copiado para a área de transferência. Ele não tem texto privado.' },
}
const FORM = '\n\n### What I expected\n\n\n\n### What I saw\n\n\n'
const DECISIONS = '/swarms/sw1/decisions'

const spec = () => ({
  members: [
    member('coordinator', { role: 'coordinator', state: 'lead' }),
    member('impl-1', { state: 'working' }),
    member('impl-2', { state: 'working' }),
    member('verifier', { role: 'verifier', state: 'awaiting_verdict' }),
    member('scout', { state: 'retired' }),
  ],
  runs: [
    run('impl-1'),
    run('impl-1', { ended_at: 1_800_000_100, end_status: 'failed' }),
    run('impl-2', { ended_at: 1_800_000_200, end_status: 'completed' }),
    run('verifier', { ended_at: 1_800_000_300, end_status: 'failed' }),
  ],
  posts: [{ text: 'one' }, { text: 'two' }, { text: 'three' }],
})
const items = () => [decision(1), decision(2, { status: 'answered', answer: { choice: 'A' } }), decision(3, { status: 'answered', answer: { choice: 'B' } })]

const notice = (pane) => textOf(pane.querySelector('[data-pane-notice]'))
const openRaw = (pane) => click(req(pane, '[data-tab="history"]'))
const copied = (env) => env.fake.clipboard.at(-1)
const line = (text, name) => text.split('\n').find((entry) => entry.startsWith(`- ${name}: `))?.slice(name.length + 4)

/** Fail or replace the answers `match` accepts until the returned function runs. */
function answer(env, match, reply) {
  const { handle } = env.backend
  env.backend.handle = (path, opts) => (match(path) ? reply(handle, path, opts) : handle(path, opts))
  return () => {
    env.backend.handle = handle
  }
}
const isDetail = (path) => path.split('?')[0] === '/swarms/sw1'
const refuse = (status) => () => {
  throw httpErr(status, status === 503 ? 'db_unavailable' : 'error')
}

for (const [language, words] of Object.entries(WORDS)) {
  test(`${language}: both parts copy exactly the fixed list, in English`, async () => {
    const { env, pane } = await openSwarm(spec(), { language })
    serveDecisions(env.backend, 'sw1', items())
    await openRaw(pane)
    for (const part of ['history', 'json']) {
      await click(req(pane, `[data-raw-segment="${part}"]`))
      await click(button(pane, words.copy))
      assert.equal(notice(pane), words.copied)
      assert.equal(
        copied(env),
        [
          '**Swarm Board diagnostics**',
          '',
          '- Swarm Board: 1.0.0-beta.2',
          '- Store schema: 1',
          '- Time: 2027-01-15T08:10:00Z',
          '- Swarm: revision 1, last post 3',
          '- Members: 4 (2 working, 1 awaiting_verdict, 1 retired)',
          '- Runs: 4 (1 running, 1 completed, 2 failed)',
          '- Failed Runs: 2',
          '- Decisions: 3 (1 open, 2 answered)',
          '- Last good read: 0 s ago',
        ].join('\n') + FORM,
        part,
      )
    }
  })
}

test('the text follows the Swarm on screen, not the export', async () => {
  const { env, pane } = await openSwarm(spec())
  await openRaw(pane)
  env.backend.addPost('sw1', { text: 'four' })
  await env.tick()
  await click(button(pane, 'Copy diagnostics'))
  assert.equal(line(copied(env), 'Swarm'), 'revision 2, last post 4')
})

test('nothing is counted as zero, and a clipboard that fails says so', async () => {
  const { env, pane } = await openSwarm({ members: [member('coordinator', { role: 'coordinator', state: 'lead' })] })
  serveDecisions(env.backend, 'sw1', [])
  await openRaw(pane)
  await click(button(pane, 'Copy diagnostics'))
  assert.deepEqual(['Members', 'Runs', 'Failed Runs', 'Decisions'].map((name) => line(copied(env), name)), ['0', '0', '0', '0'])
  env.fake.clipboardFails = true
  await click(button(pane, 'Copy diagnostics'))
  assert.equal(notice(pane), 'Could not reach the composer or the clipboard.')
})

// -- private text -------------------------------------------------------------------------------

const PRIVATE = 'zorblax'
/** `value` with the private word in every text it holds, however deep, keys included. */
const tainted = (value) => {
  if (typeof value === 'string') return `${PRIVATE} ${value}`
  if (Array.isArray(value)) return value.map(tainted)
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, inner]) => [key, tainted(inner)]))
  return value
}

test('a private word in every stored field and setting is nowhere in the text', async () => {
  const id = `${PRIVATE}-id`
  const swarm = {
    ...spec(),
    id,
    title: `${PRIVATE} title`,
    goal: `${PRIVATE} goal`,
    plan: { goal: PRIVATE, threads: [{ title: PRIVATE, tasks: [{ title: PRIVATE, owner: 'impl-1' }] }] },
    audit: [{ id: 1, swarm_id: id, at: 1_800_000_010, actor: 'lead', action: 'swarm_created', detail: { note: PRIVATE } }],
  }
  const { env, pane } = await openSwarm({}, { swarms: [swarm], title: new RegExp(PRIVATE) })
  serveDecisions(env.backend, id, [decision(1, { summary: PRIVATE, evidence: [{ kind: 'link', ref: PRIVATE, caption: PRIVATE }], answer: { choice: 'other', note: PRIVATE } })])
  // Every text of every answer, also those that should be one of a few words; the ids keep the pane on this Swarm.
  answer(env, () => true, (handle, path, opts) => {
    const res = handle(path, opts)
    const named = (entry) => ({ ...tainted(entry), ...(entry.id === id ? { id } : {}) })
    return { ...named(res), ...(res.swarms ? { swarms: res.swarms.map(named) } : {}) }
  })
  env.backend.addPost(id, { text: 'again' })
  await env.tick()
  await openRaw(pane)
  await click(button(pane, 'swarm.json'))
  await click(button(pane, 'Copy JSON (private)'))
  assert.equal(copied(env).split(PRIVATE).length > 40, true, 'the word did reach the pane')
  await click(button(pane, 'Copy diagnostics'))
  const text = copied(env)
  assert.match(text, /^\*\*Swarm Board diagnostics/)
  assert.equal(text.toLowerCase().includes(PRIVATE), false, text)
  assert.doesNotMatch(text, /impl-1|verifier|coordinator|sw1|Question|lead-session/)
  assert.deepEqual(['Members', 'Runs', 'Decisions'].map((name) => line(text, name)), ['5 (5 other)', '4 (1 running, 3 other)', '1 (1 other)'])
})

for (const [said, version, expected] of [
  ['a private word', PRIVATE, 'unknown'],
  ['a private build name', `1.0.0+${PRIVATE}`, 'unknown'],
  ['a private part', `1.2.${PRIVATE}`, 'unknown'],
  ['a private tag', `1.2.3-${PRIVATE}.1`, 'unknown'],
  ['a list with a private word', [`1.0.0-${PRIVATE}`], 'unknown'],
  ['a list with a release', ['1.0.0'], 'unknown'],
  ['a second line', `1.0.0\n${PRIVATE}`, 'unknown'],
  ['a very long number', `1.${'2'.repeat(1000)}`, 'unknown'],
  ['a release', '1.10.2', '1.10.2'],
  ['a release to test', '1.0.0-beta.12', '1.0.0-beta.12'],
]) {
  test(`the version in the text is a release number or nothing: ${said}`, async () => {
    const { fakeBackend } = await import('./harness.mjs')
    const backend = fakeBackend({ swarms: [{ id: 'sw1', title: 'Ship' }] })
    const { handle } = backend
    backend.handle = (path, opts) => (path === '/health' ? { ...handle(path, opts), version, db: { user_version: PRIVATE } } : handle(path, opts))
    const { env, pane } = await openSwarm({}, { backend })
    await openRaw(pane)
    await click(button(pane, 'Copy diagnostics'))
    assert.deepEqual(['Swarm Board', 'Store schema'].map((name) => line(copied(env), name)), [expected, 'unknown'])
    assert.equal(copied(env).includes(PRIVATE), false)
  })
}

// -- when reads fail ------------------------------------------------------------------------------

test('on a stale Swarm it keeps the last counts, tells the age of the last good read, and reads nothing', async () => {
  const { env, pane } = await openSwarm(spec())
  serveDecisions(env.backend, 'sw1', items())
  await openRaw(pane)
  answer(env, isDetail, refuse(503))
  await env.advance(125_000)
  await env.tick()
  env.clearCalls()
  await click(button(pane, 'Copy diagnostics'))
  assert.deepEqual(env.paths(), [])
  const text = copied(env)
  assert.equal(line(text, 'Members'), '4 (2 working, 1 awaiting_verdict, 1 retired)')
  assert.equal(line(text, 'Decisions'), 'unknown')
  assert.equal(line(text, 'Last good read'), '2 min 05 s ago')
  assert.equal(line(text, 'Time'), '2027-01-15T08:12:05Z')
})

test('a missing or slow Decisions route leaves that one count out, and the copy does not wait for long', async () => {
  const { env, pane } = await openSwarm(spec())
  await openRaw(pane)
  await click(button(pane, 'Copy diagnostics'))
  assert.equal(line(copied(env), 'Decisions'), 'unknown', 'the backend of this test has no such route')
  answer(env, (path) => path === DECISIONS, () => new Promise(() => {}))
  await click(button(pane, 'Copy diagnostics'))
  assert.equal(env.fake.clipboard.length, 1)
  await env.advance(2000)
  assert.equal(env.fake.clipboard.length, 2)
  assert.equal(line(copied(env), 'Decisions'), 'unknown')
})

for (const status of [503, 403, 404]) {
  test(`it can be copied when the detail answers ${status}, with the facts of the list`, async () => {
    const { env, pane } = await openSwarm(spec(), { swarms: [{ id: 'sw1', title: 'Ship', ...spec() }, { id: 'sw2', title: 'Deploy', ...spec() }] })
    answer(env, (path) => path.split('?')[0] === '/swarms/sw2', refuse(status))
    await click(req(pane, '[data-crumbs] button'))
    await click(req(pane, '[data-swarm-row="sw2"]'))
    await env.tick()
    assert.equal(hasButton(pane, 'Copy diagnostics'), false, 'only the Raw tab has the button')
    await openRaw(pane)
    assert.equal(textOf(pane.querySelector('[role="alert"]')).length > 0, true)
    env.clearCalls()
    await click(button(pane, 'Copy diagnostics'))
    assert.deepEqual(env.paths(), [])
    const text = copied(env)
    assert.deepEqual(
      ['Swarm Board', 'Swarm', 'Members', 'Runs', 'Failed Runs', 'Decisions'].map((name) => line(text, name)),
      ['1.0.0-beta.2', 'revision 1, last post 3', 'unknown', 'unknown', 'unknown', 'unknown'],
    )
    assert.equal(text.endsWith(FORM), true)
  })
}

test('it can be copied when the export cannot be read, and before it arrived', async () => {
  const { env, pane } = await openSwarm(spec())
  let fail
  answer(env, (path) => path === '/swarms/sw1/raw', () => new Promise((_, reject) => (fail = reject)))
  await openRaw(pane)
  await click(button(pane, 'Copy diagnostics'))
  await act(async () => fail(httpErr(503, 'db_unavailable')))
  await settle()
  assert.match(textOf(pane.querySelector('[role="alert"]')), /busy or unavailable/)
  await click(button(pane, 'Copy diagnostics'))
  assert.equal(env.fake.clipboard.length, 2)
  assert.equal(line(copied(env), 'Runs'), '4 (1 running, 1 completed, 2 failed)')
})

test('a copy that waits when the profile changes copies nothing', async () => {
  const { env, pane } = await openSwarm(spec())
  await openRaw(pane)
  let go
  answer(env, (path) => path === DECISIONS, () => new Promise((resolve) => (go = () => resolve({ decisions: items() }))))
  await click(button(pane, 'Copy diagnostics'))
  await act(async () => env.fake.profile.set('work'))
  await act(async () => go())
  await env.advance(2000)
  assert.deepEqual(env.fake.clipboard, [])
})
