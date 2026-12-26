// A retiring ant fades to grey over 0.3 s in the Colony. The fade sits on the sprite whose
// filter changes, never on its label, never under reduced motion, and never on other views' ants.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'
import { button, cleanup, click, member, memberRow } from './harness.mjs'
import { openGraph, req, stubReducedMotion } from './colony-port.mjs'

const cleanups = []
afterEach(async () => { await cleanup(); for (const fn of cleanups.splice(0).reverse()) fn() })

const crew = {
  members: [
    member('coordinator', { role: 'coordinator', status: 'needs_attention' }),
    member('m-1', { status: 'working', created_at: 1 }),
    member('m-2', { status: 'working', created_at: 2 }),
  ],
  plan: { goal: 'Ad-hoc' },
}
// The Lead kills m-1: its next poll retires the ant.
const killed = [crew.members[0], member('m-1', { status: 'done', run_state: 'killed', created_at: 1 }), crew.members[2]]

const spriteOf = (pane, name) => req(pane, `[data-colony-ant="${name}"]`).querySelector('svg')
const FADE = /filter\s+0?\.3s/

test('a working-to-retired change fades the sprite to grey over 0.3 s, on the same sprite element, label untouched', async () => {
  const { env, pane } = await openGraph(crew, cleanups, { width: 356 })
  const before = spriteOf(pane, 'm-1')
  assert.equal(before !== null, true, 'working ant has a sprite')
  assert.equal(before.style.filter, '', 'working sprite is not grey')

  env.backend.setMembers('sw1', killed)
  await env.tick()
  const ant = req(pane, '[data-colony-ant="m-1"]')
  const after = spriteOf(pane, 'm-1')
  assert.equal(after === before, true, 'the sprite element stays, so its filter change can transition')
  assert.equal(ant.querySelector('[data-ant-pose]')?.getAttribute('data-ant-pose'), 'retired')
  assert.match(after.style.filter, /^grayscale\(/, 'retired sprite is grey')
  assert.match(after.style.transition, FADE, 'the element whose filter changes carries the 0.3 s filter transition')
  assert.match(after.style.transition, /opacity\s+0?\.3s/, 'the dimming fades with it')
  const label = ant.querySelector('[data-colony-handle]')
  if (label) assert.equal(label.style.filter, '', 'the name label is never greyed')

  // The Members tab draws the same retired ant from the shared sprite cache: it keeps the plain sprite.
  await click(button(pane, 'Members'))
  await click(req(pane, '[data-member-group="retired"] button[aria-expanded]'))
  const rowSprite = req(memberRow(pane, 'm-1'), '[data-ant-pose="retired"] svg')
  assert.match(rowSprite.style.filter, /^grayscale\(/)
  assert.equal(rowSprite.style.transition, '', 'other views keep the plain cached sprite')
})

test('with reduced motion a retirement sets no transition on the sprite', async () => {
  stubReducedMotion(true, cleanups)
  const { env, pane } = await openGraph(crew, cleanups, { width: 356 })
  env.backend.setMembers('sw1', killed)
  await env.tick()
  const sprite = spriteOf(pane, 'm-1')
  assert.match(sprite.style.filter, /^grayscale\(/, 'retired sprite is still grey')
  assert.equal(sprite.style.transition, '', 'reduced motion: no fade')
})

test('the first Colony draw of an already retired ant carries no fade', async () => {
  // The Graph of a Swarm that ended draws its retired Members from the start.
  const { pane } = await openGraph({ ...crew, members: killed, state: 'closed' }, cleanups, { width: 356 })
  const sprite = spriteOf(pane, 'm-1')
  assert.match(sprite.style.filter, /^grayscale\(/)
  assert.equal(sprite.style.transition, '', 'first draw: nothing to fade from')
})
