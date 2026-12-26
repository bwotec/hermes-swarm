// A failed read keeps the last good screen of the open Swarm, marked as stale: what stays, what clears it,
// when the header says Reconnecting, and what the reader can still do. Never pass a DOM node to assert.*.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'
import { pathToFileURL } from 'node:url'

import { PLUGIN_PATH, WALL_START_SECONDS, absent, act, click, fakeBackend, member, mount, run, scrollFeed, settle, textOf, type, unmount } from './harness.mjs'
import { decision, lostAnswer, openDecisions, serveDecisions } from './decisions-backend.mjs'
import { assertLanded, assertNotice, holdMessages, httpErr, makePosts, onTeardown, openBoard, openSwarm, req, shownSeqs, teardown } from './seq-jump.mjs'

const { formatClock } = await import(pathToFileURL(PLUGIN_PATH).href)
afterEach(teardown)

const BUSY = () => httpErr(503, 'db_unavailable', 'locked')
const OFFLINE = () => Object.assign(new Error('Network request failed'), { name: 'BrowserNetworkError' })
const notice = (pane) => textOf(pane.querySelector('[data-stale-notice]'))
const live = (pane) => pane.querySelector('[data-live-state]')?.getAttribute('data-live-state') ?? null
const panel = (pane) => textOf(pane.querySelector('[role="tabpanel"]'))
const alert = (pane) => textOf(pane.querySelector('[role="alert"]'))
const openTab = (pane, id) => click(req(pane, `[data-tab="${id}"]`))
const at = (seconds, language = 'en') => formatClock(seconds, language)

/** Fail every request `match` accepts until the returned function runs. */
function breakReads(env, failure, match = (path) => path.startsWith('/swarms/')) {
  const handle = env.backend.handle
  env.backend.handle = (path, opts) => {
    if (match(path)) throw failure()
    return handle(path, opts)
  }
  return () => {
    env.backend.handle = handle
  }
}
const isDetail = (id) => (path) => path.split('?')[0] === `/swarms/${id}`

/** Hold the next answer to `route`, as the backend gives it now; the returned function lets it go. */
function hold(env, route) {
  const handle = env.backend.handle
  let finish
  env.backend.handle = (path, opts) => {
    const answer = handle(path, opts)
    if (path.split('?')[0] !== route) return answer
    env.backend.handle = handle
    return new Promise((resolve, reject) => {
      finish = (error) => (error ? reject(error) : resolve(answer))
    })
  }
  return async (error) => {
    assert.equal(typeof finish, 'function', `${route} was in flight`)
    await act(async () => finish(error))
    await settle()
  }
}

const TABS = ['overview', 'board', 'decisions', 'members', 'graph', 'history']
const NOTICE = {
  en: {
    busy: (time) => `Not updating since ${time}. The Swarm database is busy or unavailable. Retrying.`,
    generic: (time) => `Not updating since ${time}. Could not reach the Swarm Board backend. Retrying.`,
  },
  'pt-BR': {
    busy: (time) => `Sem atualizar desde ${time}. O banco do Swarm está ocupado ou indisponível. Tentando de novo.`,
    generic: (time) => `Sem atualizar desde ${time}. Não foi possível acessar o backend do Swarm Board. Tentando de novo.`,
  },
}

for (const language of ['en', 'pt-BR']) {
  for (const [label, failure, text] of [
    ['a busy database', BUSY, 'busy'],
    ['a lost network', OFFLINE, 'generic'],
    ['an answer with an unclassified status', () => Object.assign(new Error('429'), { status: 429 }), 'generic'],
  ]) {
    test(`${label} on the read of the open Swarm leaves every tab as it was, with a stale notice (${language})`, async () => {
      const { env, pane } = await openSwarm({ posts: makePosts(3), runs: [run('impl-1')] }, { language })
      serveDecisions(env.backend, 'sw1', [decision(1), decision(2)])
      for (const tab of TABS) {
        await openTab(pane, tab)
        await env.tick()
        const before = panel(pane)
        assert.equal(before.length > 0, true, `${tab} shows something`)
        assert.equal(notice(pane), '', `${tab}: no notice while reads succeed`)
        const restore = breakReads(env, failure)
        for (let poll = 1; poll <= 3; poll += 1) {
          await env.tick()
          assert.equal(panel(pane), before, `${tab}: same content on failure ${poll}`)
          assert.equal(notice(pane), NOTICE[language][text](at(WALL_START_SECONDS, language)), `${tab}: notice on failure ${poll}`)
          assert.equal(alert(pane), '', `${tab}: no alert`)
        }
        restore()
        await env.tick()
        assert.equal(panel(pane), before, `${tab}: same content after the next good read`)
        assert.equal(notice(pane), '', `${tab}: the next good read removes the notice`)
      }
    })
  }
}

test('when nothing answers, as in a Hermes restart, the open Swarm is marked as stale too', async () => {
  const { env, pane } = await openBoard({ posts: makePosts(3) })
  const before = panel(pane)
  for (const failure of [OFFLINE, () => new Error('boom')]) {
    const restore = breakReads(env, failure, () => true)
    await env.tick()
    assert.equal(panel(pane), before)
    assert.equal(notice(pane), NOTICE.en.generic(at(WALL_START_SECONDS)))
    restore()
    await env.tick()
    assert.equal(notice(pane), '')
  }
})

test('the Board keeps the place, the search and the very same feed through a failed read', async () => {
  const { env, pane } = await openBoard({ posts: makePosts(60) }, { layout: { clientHeight: 300, postHeight: 100 } })
  await type(req(pane, '[data-board-search]'), 'post')
  await scrollFeed(pane, 1200)
  const feed = req(pane, '[data-board-feed]')
  const top = feed.scrollTop
  const restore = breakReads(env, BUSY)
  await env.tick()
  await env.tick()
  assert.equal(pane.querySelector('[data-board-feed]') === feed, true, 'the feed was never unmounted')
  assert.deepEqual([feed.scrollTop, req(pane, '[data-board-search]').value], [top, 'post'])
  env.backend.addPost('sw1', { author: 'impl-1', text: 'post of the time offline' })
  restore()
  await env.tick()
  assert.equal(pane.querySelector('[data-board-feed]') === feed, true)
  assert.equal(shownSeqs(pane).includes(61), true, 'the next good read brings what was missed')
})

for (const [status, code, said] of [
  [401, 'error', /refused access/],
  [403, 'error', /refused access/],
  [404, 'not_found', /was not found/],
]) {
  test(`a ${status} clears a kept screen and says so, and a later 503 does not bring it back`, async () => {
    const { env, pane } = await openBoard({ posts: makePosts(3), goal: 'Ship checkout' })
    let restore = breakReads(env, BUSY)
    await env.tick()
    assert.match(panel(pane), /post 2/)
    assert.notEqual(notice(pane), '')
    restore()
    restore = breakReads(env, () => httpErr(status, code))
    await env.tick()
    assert.equal(panel(pane), alert(pane), 'nothing but the refusal is left')
    assert.match(alert(pane), said)
    assert.equal(notice(pane), '', 'no stale notice beside a refusal')
    restore()
    restore = breakReads(env, BUSY)
    await env.tick()
    assert.doesNotMatch(textOf(pane), /post 2|Ship checkout/)
    assert.equal(notice(pane), '')
    restore()
    await env.tick()
    assert.match(panel(pane), /post 2/)
  })
}

const TWO = () => [
  { id: 'sw1', title: 'Ship', posts: makePosts(2) },
  { id: 'sw2', title: 'Deploy', posts: [{ author: 'impl-1', text: 'deploy post' }] },
]

test('a late failure of the Swarm left behind changes nothing on the one opened after it', async () => {
  const { env, pane } = await openSwarm({}, { swarms: TWO() })
  const release = hold(env, '/swarms/sw1')
  await env.fireIntervals(1500)
  await env.advance(20_000)
  await click(req(pane, '[data-crumbs] button'))
  await click(req(pane, '[data-swarm-row="sw2"]'))
  await release(BUSY())
  assert.equal(notice(pane), '')
  assert.notEqual(live(pane), 'reconnecting', 'the failure of another Swarm is not a lost connection')
  await env.tick()
  assert.equal(notice(pane), '')
  assert.equal(live(pane), 'live')
})

for (const [label, change] of [
  ['profile', (env) => env.fake.profile.set('work')],
  ['connection', (env) => env.fake.connectionId.set('remote')],
]) {
  for (const outcome of ['failure', 'answer']) {
    test(`a late ${outcome} of the previous ${label} changes nothing on screen, stale or not`, async () => {
      const { env, pane } = await openBoard({ posts: makePosts(2) })
      const restore = breakReads(env, BUSY, isDetail('sw1'))
      await env.tick()
      assert.notEqual(notice(pane), '')
      restore()
      const release = hold(env, '/swarms/sw1')
      await env.fireIntervals(1500)
      await act(async () => change(env))
      const after = textOf(pane)
      assert.doesNotMatch(after, /post 2|Not updating/, 'the switch itself clears the screen and the notice')
      await release(outcome === 'failure' ? BUSY() : null)
      assert.equal(textOf(pane), after)
    })
  }
}

test('a kept Swarm leaves once the list answers without it: another backend may be answering', async () => {
  const { env, pane } = await openBoard({ posts: makePosts(2) })
  const restore = breakReads(env, BUSY)
  await env.tick()
  assert.match(panel(pane), /post 2/)
  restore()
  env.backend.handle = fakeBackend({ swarms: [{ id: 'sw9', title: 'Other' }] }).handle
  breakReads(env, BUSY, isDetail('sw1'))
  await env.tick()
  assert.doesNotMatch(textOf(pane), /post 2|Ship/)
  assert.match(alert(pane), /busy or unavailable/)
})

/** Let `ms` pass and run the pane's poll of that period, `times` times; the header's state after each. */
async function poll(env, pane, ms, times) {
  const seen = []
  for (let i = 0; i < times; i += 1) {
    await env.advance(ms)
    await env.fireIntervals(ms)
    seen.push(textOf(req(pane, '[data-live-state]')))
  }
  return seen
}

test('Reconnecting follows the time since the last good read at the fast and at the slow cadence', async () => {
  const said = `Reconnecting · last update ${at(WALL_START_SECONDS)}`
  for (const [state, ms, during, good] of [
    ['active', 1500, ['Live', 'Live', said, said], 'Live'],
    ['closed', 10_000, [`Closed ${said}`, `Closed ${said}`], 'Closed'],
  ]) {
    for (const match of [() => true, (path) => path.startsWith('/swarms?')]) {
      const { env, pane } = await openSwarm({ state, posts: makePosts(2) })
      const restore = breakReads(env, BUSY, match)
      assert.deepEqual(await poll(env, pane, ms, during.length), during, state)
      restore()
      assert.deepEqual(await poll(env, pane, ms, 8), Array(8).fill(good), `${state}: never while reads succeed`)
      await teardown()
    }
  }
})

test('one failure after a long quiet time reads Reconnecting, with the time of the last good read', async () => {
  const { env, pane } = await openSwarm({ posts: makePosts(2) })
  await env.advance(3_600_000)
  const restore = breakReads(env, OFFLINE)
  await env.fireIntervals(1500)
  assert.equal(textOf(req(pane, '[data-live-state]')), `Reconnecting · last update ${at(WALL_START_SECONDS)}`)
  assert.match(notice(pane), new RegExp(`since ${at(WALL_START_SECONDS)}`))
  restore()
})

test('a pane opened again shows the time of the Swarm it kept, not that of the list read meanwhile', async () => {
  const { env, pane } = await openSwarm({ posts: makePosts(2) })
  await openTab(pane, 'members')
  await unmount(pane)
  await env.advance(3_600_000)
  await env.tick()
  const restore = breakReads(env, BUSY)
  const again = await mount(env.fake.lastWorkspace().options.render())
  await env.tick()
  assert.match(panel(again), /impl-1/)
  assert.match(notice(again), new RegExp(`since ${at(WALL_START_SECONDS)}`))
  restore()
  await env.tick()
  assert.equal(notice(again), '')
})

test('timers stop at the last good read and go on from the real time after it', async () => {
  const started = WALL_START_SECONDS - 60
  const { env, pane } = await openSwarm({
    members: [member('coordinator', { role: 'coordinator' }), member('impl-1', { run_open_since: started })],
    runs: [run('impl-1', { started_at: started, ended_at: null })],
  })
  await openTab(pane, 'members')
  const timer = () => textOf(req(pane, '[data-run-timer]'))
  assert.equal(timer(), '01:00')
  const restore = breakReads(env, BUSY)
  await env.fireIntervals(1500)
  await env.advance(30_000)
  await env.fireIntervals(1000)
  await env.fireIntervals(1500)
  assert.equal(timer(), '01:00', 'nothing says that the Run is still going')
  assert.equal(env.liveIntervals().some((t) => t.ms === 1000), false, 'and no clock ticks for it')
  restore()
  await env.fireIntervals(1500)
  assert.equal(timer(), '01:30')
  await env.advance(1000)
  await env.fireIntervals(1000)
  assert.equal(timer(), '01:31')
})

test('on a stale screen a jump and Load earlier report the failure where the reader asked', async () => {
  const { env, pane } = await openBoard({ posts: makePosts(230, (seq) => (seq === 230 ? { author: 'coordinator', text: 'see #3 and #100' } : null)) })
  const restore = breakReads(env, BUSY)
  await env.tick()
  await click(req(pane, '[data-seq="230"] [data-seq-ref="100"]'))
  assertLanded(pane, 100, 'a loaded post is still one click away')
  await click(req(pane, '[data-seq="230"] [data-seq-ref="3"]'))
  assertNotice(pane, 'Could not load post #3.', 'Retry')
  await scrollFeed(pane, req(pane, '[data-board-feed]').scrollHeight)
  await click(req(pane, '[data-board-earlier] button'))
  assert.match(textOf(req(pane, '[data-board-earlier]')), /Could not load|Retry/)
  await openTab(pane, 'graph')
  await click(req(pane, '[data-graph-view="mentions"]'))
  assert.match(textOf(req(pane, '[data-mentions-status]')), /Retry/)
  restore()
  await env.tick()
  await openTab(pane, 'board')
  await click(req(pane, '[data-seq="230"] [data-seq-ref="3"]'))
  assertLanded(pane, 3, 'the same jump lands after recovery')
})

test('a failed poll does not cancel a jump that is still loading', async () => {
  const { env, pane } = await openBoard({ posts: makePosts(230, (seq) => (seq === 230 ? { author: 'coordinator', text: 'see #3' } : null)) })
  const held = holdMessages(env)
  await click(req(pane, '[data-seq="230"] [data-seq-ref="3"]'))
  assert.equal(held.count(), 1)
  const restore = breakReads(env, BUSY, isDetail('sw1'))
  await env.tick()
  assert.notEqual(notice(pane), '')
  await held.releaseAll()
  assertLanded(pane, 3)
  await env.tick()
  assertLanded(pane, 3, 'and the next failed poll does not leave the post')
  restore()
})

test('a failed Raw export says so in the Raw tab, keeps the last export, and is asked again after a good poll', async () => {
  const { env, pane } = await openSwarm({ posts: makePosts(2) })
  await openTab(pane, 'history')
  await env.tick()
  await click(req(pane, '[data-raw-segment="json"]'))
  const json = textOf(req(pane, '[data-raw-json]'))
  await click(req(pane, '[data-raw-segment="history"]'))
  let restore = breakReads(env, BUSY, (path) => path.endsWith('/raw'))
  const refresh = [...pane.querySelectorAll('[role="tabpanel"] button')].find((el) => textOf(el) === 'Refresh')
  await click(refresh)
  assert.match(alert(pane), /busy or unavailable/)
  await click(req(pane, '[data-raw-segment="json"]'))
  assert.equal(textOf(req(pane, '[data-raw-json]')), json)
  await openTab(pane, 'board')
  assert.match(panel(pane), /post 2/, 'the other tabs never noticed')
  await openTab(pane, 'history')
  restore()
  await env.tick()
  assert.equal(alert(pane), '')
  restore = breakReads(env, () => httpErr(403), (path) => path.endsWith('/raw'))
  await click([...pane.querySelectorAll('[role="tabpanel"] button')].find((el) => textOf(el) === 'Refresh'))
  assert.equal(panel(pane), `${alert(pane)}Copy diagnostics`, 'a refused export still clears the Swarm')
  assert.match(alert(pane), /refused access/)
  restore()
})

// -- Decisions ----------------------------------------------------------------------------------

const control = (pane, n, name) => req(pane, `[data-decision="${n}"] [data-decision-control="${name}"]`)
const staged = (pane) => [...pane.querySelectorAll('[data-decision][data-staged]')].map((el) => `${el.getAttribute('data-decision')}:${el.getAttribute('data-staged')}`)
const send = (pane) => req(pane, '[data-decisions-bar="send"]')
const status = (pane) => textOf(req(pane, '[data-decisions-status]'))

async function write(area, value) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set.call(area, value)
    area.dispatchEvent(new window.Event('input', { bubbles: true }))
  })
  await settle()
}

/** Three Decisions: D1 marked, D2 in an open form with a note, D3 untouched; then every read fails. */
async function staleDecisions(options) {
  const { env, api, pane } = await openDecisions([decision(1), decision(2), decision(3)], options)
  onTeardown(() => env.unload())
  await click(control(pane, 1, 'agree'))
  await click(control(pane, 2, 'choose'))
  await click(req(pane, '[data-decision="2"] input[value="B"]'))
  await write(req(pane, '[data-decision="2"] textarea'), 'only on Mondays')
  const restore = breakReads(env, OFFLINE, () => true)
  await env.tick()
  assert.notEqual(notice(pane), '')
  return { env, api, pane, restore }
}
const form = (pane) => {
  const area = pane.querySelector('[data-decision="2"] textarea')
  return { staged: staged(pane), choice: pane.querySelector('[data-decision="2"] input:checked')?.value, note: area?.value }
}
const MARKED = { staged: ['1:A'], choice: 'B', note: 'only on Mondays' }

test('marked answers, a note and an open form stay through a failed read, in the same fields', async () => {
  const { env, pane, restore } = await staleDecisions()
  const area = pane.querySelector('[data-decision="2"] textarea')
  assert.deepEqual(form(pane), MARKED)
  await write(area, 'only on Mondays, after ten')
  await env.tick()
  restore()
  await env.tick()
  assert.deepEqual(form(pane), { ...MARKED, note: 'only on Mondays, after ten' })
  assert.equal(pane.querySelector('[data-decision="2"] textarea') === area, true, 'the field was never replaced')
})

test('Send on a stale screen never looks delivered: it reads Not confirmed until the server answers, and records once', async () => {
  const { env, api, pane, restore } = await staleDecisions()
  await click(send(pane))
  assert.equal(textOf(send(pane)), 'Try again')
  assert.match(status(pane), /did not confirm the last Send\. Your choices are kept/)
  assert.match(textOf(req(pane, '[data-decision="1"]')), /Not confirmed/)
  assert.equal(absent(pane, '[data-decisions-group="answered"]'), true, 'the card is not among the answered ones')
  assert.deepEqual([api.sends.length, api.items[0].status, env.fake.submitted?.length ?? 0], [0, 'open', 0])
  const asked = env.calls.filter((c) => c.opts?.method === 'POST').at(-1).opts.body
  restore()
  await env.tick()
  assert.equal(textOf(send(pane)), 'Try again', 'a good read confirms nothing by itself')
  await click(send(pane))
  assert.deepEqual(api.sends, [asked], 'the same batch, with the revision the operator saw')
  assert.equal(api.items[0].status, 'answered')
  assert.equal(absent(pane, '[data-decisions-group="answered"]'), false)
})

test('a Send recorded while its answer was lost is not recorded twice after recovery', async () => {
  const { env, api, pane } = await openDecisions([decision(1), decision(2)])
  onTeardown(() => env.unload())
  await click(control(pane, 1, 'agree'))
  const restore = breakReads(env, lostAnswer, isDetail('sw1'))
  await env.tick()
  api.loseNext = true
  await click(send(pane))
  assert.match(status(pane), /did not confirm/)
  assert.equal(textOf(send(pane)), 'Try again')
  restore()
  await click(send(pane))
  assert.equal(api.sends.length, 2)
  assert.equal(api.sends[0].batch, api.sends[1].batch)
  assert.equal(env.backend.swarm('sw1').posts.filter((p) => p.text === '[answer]').length, 1)
})

test('an answer to a question revised while the screen was stale is refused, not taken for the new one', async () => {
  const { env, api, pane } = await openDecisions([decision(1), decision(2)])
  onTeardown(() => env.unload())
  await click(control(pane, 1, 'agree'))
  const restore = breakReads(env, BUSY, (path) => path === '/swarms/sw1/decisions' || isDetail('sw1')(path))
  await env.tick()
  api.revise(1, { title: 'Another question' })
  await click(send(pane))
  assert.equal(api.items[0].status, 'open')
  assert.match(status(pane), /D1 changed while you were choosing/)
  restore()
  await env.tick()
  assert.match(textOf(req(pane, '[data-decision="1"]')), /Another question/)
})

const RAW = '/swarms/sw1/raw'
/** A failed Raw export whose automatic retry is still out: the returned function answers it. */
async function rawRetryOut(env, pane) {
  const restore = breakReads(env, BUSY, (path) => path === RAW)
  await openTab(pane, 'history')
  restore()
  const release = hold(env, RAW)
  await env.fireIntervals(1500)
  return release
}
const backToList = (pane) => click(req(pane, '[data-crumbs] button'))
const openRow = async (env, pane, id) => {
  await click(req(pane, `[data-swarm-row="${id}"]`))
  await env.tick()
}

for (const [label, leave] of [
  ['profile', async (env) => act(async () => env.fake.profile.set('work'))],
  ['connection', async (env) => act(async () => env.fake.connectionId.set('remote'))],
  [
    'visit',
    async (env, pane) => {
      await backToList(pane)
      await openRow(env, pane, 'sw2')
      await backToList(pane)
    },
  ],
]) {
  for (const status of [403, 503]) {
    test(`a late ${status} on the Raw export of the previous ${label} changes nothing on the same Swarm opened again`, async () => {
      const { env, pane } = await openSwarm({}, { swarms: TWO() })
      const release = await rawRetryOut(env, pane)
      await leave(env, pane)
      await env.tick()
      await openRow(env, pane, 'sw1')
      await openTab(pane, 'history')
      assert.equal(absent(pane, '[data-raw-segment]'), false, 'the export was asked again')
      const before = panel(pane)
      await release(httpErr(status))
      assert.equal(panel(pane), before)
      assert.equal(alert(pane), '')
      await openTab(pane, 'board')
      assert.match(panel(pane), /post 2/)
    })
  }
}

test('a Raw export that is still being asked again is not asked twice', async () => {
  const { env, pane } = await openSwarm({ posts: makePosts(2) })
  const release = await rawRetryOut(env, pane)
  const asked = () => env.paths().filter((path) => path === RAW).length
  const before = asked()
  await env.fireIntervals(1500)
  assert.equal(asked(), before)
  await release()
  assert.equal(alert(pane), '')
})

for (const status of [401, 403]) {
  test(`a ${status} on the list leaves no count of the Decisions of the open Swarm`, async () => {
    const { env, pane } = await openDecisions([decision(1)])
    onTeardown(() => env.unload())
    assert.equal(textOf(req(pane, '[data-tab="decisions"] [data-tab-count]')), '1')
    const restore = breakReads(env, () => httpErr(status), (path) => path.split('?')[0] === '/swarms')
    await env.tick()
    assert.match(textOf(pane), /refused access/)
    assert.equal(absent(pane, '[data-tab-count]'), true)
    restore()
  })
}

test('a slow read of the Decisions does not move the time of the last good read', async () => {
  const { env, api, pane } = await openDecisions([decision(1)])
  onTeardown(() => env.unload())
  api.add(decision(2))
  const release = hold(env, '/swarms/sw1/decisions')
  await env.fireIntervals(1500)
  await env.advance(5500)
  await release(BUSY())
  const restore = breakReads(env, BUSY)
  await env.advance(1500)
  await env.fireIntervals(1500)
  assert.equal(live(pane), 'reconnecting', '7 s after the Swarm was read')
  assert.equal(textOf(req(pane, '[data-live-state]')), `Reconnecting · last update ${at(WALL_START_SECONDS)}`)
  assert.match(notice(pane), new RegExp(`since ${at(WALL_START_SECONDS)}`), 'the header and the notice name the same time')
  restore()
})
