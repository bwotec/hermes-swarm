// Transcript rows are private conversation data: the tail timer lives only while its panel can be
// seen, and an answer that arrives for a closed panel, another Member, tab, profile or a closed pane
// is never painted.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import {
  act,
  button,
  cleanup,
  click,
  fakeGateway,
  member,
  memberRow,
  mount,
  openMembers,
  openPane,
  run,
  settle,
  setup,
  textOf,
  unmount,
} from './harness.mjs'

afterEach(cleanup)

const members = [
  member('coordinator', { role: 'coordinator', status: 'queued', rule: 'awaiting_start' }),
  member('impl-1', { subagent_id: 'sa-1' }),
  member('impl-2', { subagent_id: 'sa-2' }),
]
const runs = [run('impl-1', { subagent_id: 'sa-1' }), run('impl-2', { subagent_id: 'sa-2' })]
const SECRET = 'impl-1 private transcript row'
const row = (text) => ({ role: 'assistant', text, timestamp: 1_800_000_010, row_kind: 'message' })

async function viewer() {
  const gateway = fakeGateway()
    .child('sa-1', { rows: [row(SECRET)], running: true })
    .child('sa-2', { rows: [row('impl-2 row')], running: true })
  const { env, pane } = await openMembers({ gateway, swarm: { members, runs } })
  return { env, pane, gateway }
}

const tailTimers = (env) => env.liveIntervals().filter((timer) => timer.ms === 3000).length
const transcriptRequests = (env) => env.fake.requests.filter((r) => r.method === 'session.transcript').length
const open = (pane, name) => click(button(memberRow(pane, name), 'Transcript'))

test('switching Member disposes the old tail; only one tail ever runs', async () => {
  const { env, pane } = await viewer()
  await open(pane, 'impl-1')
  assert.equal(tailTimers(env), 1)
  await click(button(pane, 'All Members'))
  assert.equal(tailTimers(env), 0, 'Back disposes it')
  await open(pane, 'impl-2')
  assert.equal(tailTimers(env), 1)
  assert.doesNotMatch(textOf(pane), new RegExp(SECRET))
})

test('switching tab disposes the tail and closes the panel', async () => {
  const { env, pane } = await viewer()
  await open(pane, 'impl-1')
  await click(button(pane, 'Board'))
  assert.equal(tailTimers(env), 0)
  const asked = transcriptRequests(env)
  await env.tick()
  assert.equal(transcriptRequests(env), asked, 'no request after the tab switch')
  await click(button(pane, 'Members'))
  assert.ok(memberRow(pane, 'impl-1') !== null, 'back on the roster')
  assert.doesNotMatch(textOf(pane), new RegExp(SECRET))
})

test('closing the pane disposes the tail', async () => {
  const { env, pane } = await viewer()
  await open(pane, 'impl-1')
  await unmount(pane)
  assert.equal(tailTimers(env), 0)
  const asked = transcriptRequests(env)
  await env.tick()
  assert.equal(transcriptRequests(env), asked)
})

test('unloading the plugin disposes the tail', async () => {
  const { env, pane } = await viewer()
  await open(pane, 'impl-1')
  env.unload()
  assert.equal(tailTimers(env), 0)
})

test('an answer that arrives after a Member switch is not painted on the new Member', async () => {
  const { env, pane, gateway } = await viewer()
  gateway.hold()
  await open(pane, 'impl-1')
  await click(button(pane, 'All Members'))
  await open(pane, 'impl-2')
  await gateway.release()
  await env.tick()
  assert.match(textOf(pane.querySelector('[data-transcript]')), /@impl-2/)
  assert.match(textOf(pane), /impl-2 row/)
  assert.doesNotMatch(textOf(pane), new RegExp(SECRET))
  assert.equal(tailTimers(env), 1, 'and it starts no second tail')
})

test('an answer that arrives after a tab switch is not painted', async () => {
  const { env, pane, gateway } = await viewer()
  gateway.hold()
  await open(pane, 'impl-1')
  await click(button(pane, 'Board'))
  await gateway.release()
  await click(button(pane, 'Members'))
  assert.doesNotMatch(textOf(pane), new RegExp(SECRET))
  assert.equal(tailTimers(env), 0)
})

test('an answer that arrives after a profile switch is not painted', async () => {
  const { env, pane, gateway } = await viewer()
  gateway.hold()
  await open(pane, 'impl-1')
  await act(async () => env.fake.profile.set('work'))
  await gateway.release()
  await env.tick()
  assert.doesNotMatch(textOf(pane), new RegExp(SECRET))
  assert.equal(pane.querySelectorAll('[data-transcript]').length, 0)
  assert.equal(tailTimers(env), 0)
})

test('a profile switch stops a running tail and forgets its rows, even for a Swarm with the same id', async () => {
  const { env, pane } = await viewer()
  await open(pane, 'impl-1')
  assert.match(textOf(pane), new RegExp(SECRET))
  // The same fake backend answers for the new profile, so it holds a Swarm `sw1` too.
  await act(async () => env.fake.profile.set('work'))
  assert.equal(tailTimers(env), 0, 'the tail stops with the scope')
  await env.tick()
  await click(button(pane, /Ship/))
  await env.tick()
  await click(button(pane, 'Members'))
  assert.doesNotMatch(textOf(pane), new RegExp(SECRET))
  assert.ok(memberRow(pane, 'impl-1') !== null, 'the roster, not the old panel')
})

test('the panel closes and its tail stops when its Swarm detail becomes an error', async () => {
  const { env, pane } = await viewer()
  await open(pane, 'impl-1')
  assert.match(textOf(pane), new RegExp(SECRET))
  env.backend.removeSwarm('sw1')
  await env.tick()
  assert.doesNotMatch(textOf(pane), new RegExp(SECRET))
  assert.equal(pane.querySelectorAll('[data-transcript-row]').length, 0)
  assert.equal(tailTimers(env), 0)
  const asked = transcriptRequests(env)
  await env.tick()
  assert.equal(transcriptRequests(env), asked, 'no request for a Swarm that is gone')
})

test('a Member rebound to another subagent is another transcript: the old reply is never painted', async () => {
  const { env, pane, gateway } = await viewer()
  gateway.hold()
  await open(pane, 'impl-1')
  env.backend.setMembers('sw1', [members[0], member('impl-1', { subagent_id: 'new' }), members[2]])
  await env.tick()
  await gateway.release()
  await env.tick()
  assert.doesNotMatch(textOf(pane), new RegExp(SECRET))
  assert.equal(pane.querySelectorAll('[data-transcript-row]').length, 0)
  assert.equal(tailTimers(env), 0)
})

test('an answer that arrives after the pane closed is not painted when it reopens', async () => {
  const { env, pane, gateway } = await viewer()
  gateway.hold()
  await open(pane, 'impl-1')
  await unmount(pane)
  await gateway.release()
  assert.equal(tailTimers(env), 0)
  const again = await mount(env.fake.lastWorkspace().options.render())
  await env.tick()
  assert.doesNotMatch(textOf(again), new RegExp(SECRET))
  assert.equal(again.querySelectorAll('[data-transcript]').length, 0)
})

// -- late answers on every exit path -----------------------------------------------------------

const rowsShown = (pane) => pane.querySelectorAll('[data-transcript-row]').length

test('the selected Swarm changes while a reply is pending: the reply is never painted', async () => {
  const gateway = fakeGateway().child('sa-1', { rows: [row(SECRET)], running: true })
  // Both Swarms hold a Member `impl-1` on `sa-1`, so only the Swarm tells the panels apart.
  const env = await setup({
    gateway,
    swarms: [
      { id: 'sw1', title: 'Ship', members, runs },
      { id: 'sw2', title: 'Other', members, runs },
    ],
  })
  const pane = await openPane(env)
  await click(button(pane, /Ship/))
  await env.tick()
  await click(button(pane, 'Members'))
  gateway.hold()
  await open(pane, 'impl-1')
  await click(button(pane, 'Swarms'))
  await click(button(pane, /Other/))
  await env.tick()
  await click(button(pane, 'Members'))
  await gateway.release()
  await env.tick()
  assert.doesNotMatch(textOf(pane), new RegExp(SECRET))
  assert.equal(pane.querySelectorAll('[data-transcript]').length, 0, 'Other shows its roster')
  assert.equal(tailTimers(env), 0)
  await click(button(pane, 'Swarms'))
  await click(button(pane, /Ship/))
  await env.tick()
  await click(button(pane, 'Members'))
  assert.doesNotMatch(textOf(pane), new RegExp(SECRET), 'nor when Ship is opened again')
})

test('the plugin unloads while a reply is pending: nothing is painted and nothing re-arms', async () => {
  const { env, pane, gateway } = await viewer()
  gateway.hold()
  await open(pane, 'impl-1')
  env.unload()
  await gateway.release()
  assert.doesNotMatch(textOf(pane), new RegExp(SECRET))
  assert.equal(rowsShown(pane), 0)
  assert.equal(env.liveIntervals().length, 0, 'no timer of any kind after unload')
})

test('the plugin unloads while a tail is live: the tail asks nothing more', async () => {
  const { env, pane, gateway } = await viewer()
  await open(pane, 'impl-1')
  assert.equal(tailTimers(env), 1)
  env.unload()
  assert.equal(tailTimers(env), 0)
  const asked = transcriptRequests(env)
  gateway.append('sa-1', row('after unload'))
  await env.tick()
  assert.equal(transcriptRequests(env), asked)
  assert.doesNotMatch(textOf(pane), /after unload/)
})

test('the same Member opened twice: the first reply, answering last, never paints into the second panel', async () => {
  const { env, pane, gateway } = await viewer()
  gateway.hold()
  await open(pane, 'impl-1') // its answer is computed now: the SECRET row
  await click(button(pane, 'All Members'))
  gateway.replace('sa-1', [row('second panel row')])
  await open(pane, 'impl-1') // answers reset: true with the new row
  await gateway.release({ newestFirst: true })
  await env.tick()
  assert.match(textOf(pane), /second panel row/)
  assert.doesNotMatch(textOf(pane), new RegExp(SECRET))
  assert.equal(rowsShown(pane), 1)
  assert.equal(tailTimers(env), 1, 'one tail, for the second panel')
})

test('a running tail whose next poll answers available: false: the rows go and the tail stops', async () => {
  const { env, pane, gateway } = await viewer()
  await open(pane, 'impl-1')
  assert.equal(rowsShown(pane), 1)
  gateway.drop('sa-1')
  await env.tick()
  assert.equal(rowsShown(pane), 0)
  assert.doesNotMatch(textOf(pane), new RegExp(SECRET))
  assert.match(textOf(pane), /This transcript is not available/)
  assert.equal(tailTimers(env), 0)
})

test('a tail tick that fires while the previous poll is still waiting asks nothing and duplicates nothing', async () => {
  const { env, pane, gateway } = await viewer()
  await open(pane, 'impl-1')
  const asked = transcriptRequests(env)
  gateway.hold()
  gateway.append('sa-1', row('new row'))
  const [tail] = env.liveIntervals().filter((timer) => timer.ms === 3000)
  // The host clock fires the tail twice while the first poll waits for its reply.
  await act(async () => {
    tail.fn()
    tail.fn()
  })
  await settle()
  assert.equal(transcriptRequests(env), asked + 1, 'one request in flight')
  await gateway.release()
  assert.deepEqual(
    [...pane.querySelectorAll('[data-transcript-row]')].map((el) => textOf(el.lastElementChild)),
    ['new row', SECRET],
  )
})

test('an older reply answering available: false does not stop the tail of the newer panel', async () => {
  const { env, pane, gateway } = await viewer()
  gateway.drop('sa-1') // impl-1's answer, computed now, is available: false
  gateway.hold()
  await open(pane, 'impl-1')
  await click(button(pane, 'All Members'))
  await open(pane, 'impl-2')
  await gateway.release({ newestFirst: true }) // impl-2 lands (its tail starts), then impl-1's
  assert.match(textOf(pane), /impl-2 row/)
  assert.doesNotMatch(textOf(pane), /This transcript is not available/)
  assert.equal(tailTimers(env), 1, "impl-2's tail survives the stale answer")
})

test('an older reply answering a 4001 refusal does not end the newer panel', async () => {
  const { env, pane, gateway } = await viewer()
  gateway.refuse('not_found')
  gateway.hold()
  await open(pane, 'impl-1') // its answer, computed now, is the refusal
  gateway.refuse(null)
  await click(button(pane, 'All Members'))
  await open(pane, 'impl-2')
  await gateway.release({ newestFirst: true })
  assert.match(textOf(pane), /impl-2 row/)
  assert.equal(pane.querySelectorAll('[data-transcript] [role="alert"]').length, 0)
  assert.equal(tailTimers(env), 1)
})
