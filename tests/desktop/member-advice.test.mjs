// The line of a Member that asked for advice: how often in this Swarm, how many calls failed or have not finished, when
// the last one was, and which models answered. Never pass a DOM node, document or window to assert.*.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { afterEach, test } from 'node:test'

import { WALL_START_SECONDS as NOW, REPO, absent, button, cleanup, click, fakeBackend, member, memberRow, openPane, run, setup, textOf } from './harness.mjs'

afterEach(cleanup)

const DAY = 86_400
const line = (pane, name = 'impl-1') => {
  const el = memberRow(pane, name).querySelector('[data-member-advice]')
  return el ? textOf(el) : null
}
/** The clock time of `seconds` as the pane writes it. */
const clock = (language, seconds) => new Intl.DateTimeFormat(language, { timeStyle: 'short' }).format(new Date(seconds * 1000))

const asked = (over = {}) => ({ calls: 1, failed: 0, unfinished: 0, last_at: NOW - 60, models: ['big'], ...over })

/** The tab Members of a Swarm in which `impl-1` has `advice` as the engine sends it, and `impl-2` never asked. */
async function openAdvice({ language = 'en', advice, state, runState = 'running' }) {
  const members = [member('coordinator', { role: 'coordinator' }), member('impl-1', { run_state: runState }), member('impl-2')]
  const backend = fakeBackend({ language, swarms: [{ id: 'sw1', title: 'Ship', state, members, runs: [run('impl-1', { started_at: NOW - 900 })] }] })
  const { handle } = backend
  backend.handle = (path, opts) => {
    const res = handle(path, opts)
    if (advice === undefined || !Array.isArray(res?.members)) return res
    return { ...res, members: res.members.map((row) => (row.name === 'impl-1' ? { ...row, advice } : row)) }
  }
  const env = await setup({ backend })
  const pane = await openPane(env)
  await click(button(pane, /Ship/))
  await env.tick()
  await click(pane.querySelector('[data-tab="members"]'))
  return { env, pane }
}

const LINES = {
  en: [
    [asked(), (at) => `Advice in this Swarm: 1 request · ${at} · via big`],
    [asked({ calls: 3, failed: 1 }), (at) => `Advice in this Swarm: 3 requests · 1 failed · last: ${at} · via big`],
    [asked({ calls: 4, failed: 2, unfinished: 2, models: [] }), (at) => `Advice in this Swarm: 4 requests · 2 failed · 2 not finished · last: ${at}`],
    [asked({ unfinished: 1, models: [] }), (at) => `Advice in this Swarm: 1 request · 1 not finished · ${at}`],
    [asked({ calls: 2, models: ['big', 'old/model'] }), (at) => `Advice in this Swarm: 2 requests · last: ${at} · via big, old/model`],
  ],
  'pt-BR': [
    [asked(), (at) => `Conselhos neste Swarm: 1 pedido · ${at} · via big`],
    [asked({ calls: 3, failed: 1 }), (at) => `Conselhos neste Swarm: 3 pedidos · 1 falhou · último: ${at} · via big`],
    [asked({ calls: 4, failed: 2, unfinished: 2, models: [] }), (at) => `Conselhos neste Swarm: 4 pedidos · 2 falharam · 2 não terminaram · último: ${at}`],
    [asked({ unfinished: 1, models: [] }), (at) => `Conselhos neste Swarm: 1 pedido · 1 não terminou · ${at}`],
    [asked({ calls: 2, models: ['big', 'old/model'] }), (at) => `Conselhos neste Swarm: 2 pedidos · último: ${at} · via big, old/model`],
  ],
}
for (const [language, cases] of Object.entries(LINES)) {
  test(`${language}: the line has the number of calls, how they ended, the time of the last one and the models`, async () => {
    for (const [advice, words] of cases) {
      const { pane } = await openAdvice({ language, advice })
      assert.equal(line(pane), words(clock(language, advice.last_at)))
      assert.equal(line(pane, 'impl-2'), null)
      await cleanup()
    }
  })
}

test('a call of another day has its date, also when the day changes under an open pane', async () => {
  const { env, pane } = await openAdvice({ advice: asked() })
  assert.equal(line(pane).includes(`1 request · ${clock('en', NOW - 60)} ·`), true)
  await env.advance(DAY * 1000)
  await env.tick()
  const dated = new Intl.DateTimeFormat('en', { dateStyle: 'short', timeStyle: 'short' }).format(new Date((NOW - 60) * 1000))
  assert.equal(line(pane).includes(`1 request · ${dated} ·`), true)
})

test('nobody who never asked has a line, and an engine that does not know the advice brings none', async () => {
  const { pane } = await openAdvice({})
  assert.equal(memberRow(pane, 'impl-1') !== null, true)
  assert.equal(absent(pane, '[data-member-advice]'), true)
})

test('the line is quiet text: no control, no mark, and the type and ink of the line above it', async () => {
  const { pane } = await openAdvice({ advice: asked({ calls: 3, failed: 1, unfinished: 1 }) })
  const el = memberRow(pane, 'impl-1').querySelector('[data-member-advice]')
  const stamp = memberRow(pane, 'impl-1').querySelector('[data-member-stamp]')
  assert.equal(el.querySelectorAll('svg, img, button, a, [title]').length, 0)
  assert.deepEqual([el.hasAttribute('tabindex'), el.hasAttribute('role')], [false, false])
  assert.deepEqual([el.style.color, el.style.fontSize, el.style.overflowWrap], [stamp.style.color, stamp.style.fontSize, 'anywhere'])
})

test('a retired Member and a closed Swarm keep the line', async () => {
  const { pane } = await openAdvice({ advice: asked(), runState: 'killed' })
  await click(pane.querySelector('[data-member-group="retired"] button'))
  assert.match(line(pane), /^Advice in this Swarm: 1 request/)
  await cleanup()
  const closed = await openAdvice({ advice: asked(), runState: 'stopped', state: 'closed' })
  assert.match(line(closed.pane), /^Advice in this Swarm: 1 request/)
})

test('a call and its end reach the open pane at the next poll, although they change no revision', async () => {
  const printed = spawnSync(
    '/usr/bin/python3',
    ['-I', '-B', '-c', `import json, sys; sys.path.insert(0, ${JSON.stringify(REPO)}); from tests.api.poll_story import record_advice; print(json.dumps(record_advice()))`],
    { encoding: 'utf8', maxBuffer: 1 << 26 },
  )
  assert.equal(printed.status, 0, printed.stderr)
  const steps = JSON.parse(printed.stdout)
  assert.equal(new Set(steps.map(({ answer }) => answer.rev)).size, 1)
  let at = 0
  const wrong = []
  const backend = {
    handle(path) {
      const url = new URL(path, 'http://plugin.invalid')
      if (url.pathname === '/health') return { ok: true, config: { language: 'en' }, detail_parts: true }
      if (url.pathname === '/swarms') return { ...steps[at].list, rev: 'the same', unchanged: false }
      const { id, rev, stall, stall_episode, lead_ended, open_decisions } = steps[at].answer
      url.searchParams.delete('round')
      const query = Object.fromEntries(url.searchParams)
      if (JSON.stringify(query) === JSON.stringify(steps[at].query)) return steps[at].answer
      if (at === 0) return { id, rev, unchanged: true, stall, stall_episode, lead_ended, open_decisions }
      wrong.push(query)
      throw Object.assign(new Error(`400: ${path}`), { status: 400 })
    },
  }
  const env = await setup({ backend, now: steps[0].now })
  const pane = await openPane(env)
  await click(button(pane, /Recorded Swarm/))
  await env.tick()
  await click(pane.querySelector('[data-tab="members"]'))
  assert.equal(absent(pane, '[data-member-advice]'), true)
  const seen = []
  for (at = 1; at < steps.length; at += 1) {
    await env.tick()
    seen.push(line(pane).split(` · ${clock('en', steps[at].now)}`))
  }
  assert.deepEqual(wrong, [], 'the pane asked what the engine was asked')
  assert.deepEqual(seen, [['Advice in this Swarm: 1 request · 1 not finished', ''], ['Advice in this Swarm: 1 request', ' · via big']])
})
