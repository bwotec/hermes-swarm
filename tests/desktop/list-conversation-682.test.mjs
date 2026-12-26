// Each row of the Swarm list names the conversation of its Swarm on a line of its own. A click on
// that line opens the conversation, and a click anywhere else on the row opens the Swarm.
// Never pass a DOM node, a document or a window to assert.*.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import { absent, cleanup, click, loadFakeSdk, member, openPane, setup, textOf } from './harness.mjs'

afterEach(cleanup)

const LONG = 'Rebuild the greenhouse irrigation plan with the new pump, the two old tanks and everything that the neighbours asked for'
const swarm = (id, title, rest = {}) => ({ id, title, members: [member('impl-1')], posts: [{ text: 'hi' }], lead_session_id: `chat-${id}`, ...rest })
const SWARMS = [swarm('sw1', 'Water the garden'), swarm('sw2', 'Paint the fence'), swarm('sw3', 'Old roof', { state: 'closed' })]

/** The list of a backend that sends `titles[id]` as the title of that Swarm's conversation. */
async function openList(titles, { language = 'en', swarms = SWARMS } = {}) {
  const env = await setup({ language, swarms })
  const { summary } = env.backend
  env.backend.summary = (s) => ({ ...summary(s), ...(s.id in titles ? { lead_session_title: titles[s.id] } : {}) })
  env.rename = (id, title) => {
    titles[id] = title
    env.backend.swarm(id).rev += 1
    return env.tick()
  }
  return { env, pane: await openPane(env) }
}

const row = (pane, id = 'sw1') => pane.querySelector(`[data-swarm-row="${id}"]`)
const item = (pane, id = 'sw1') => pane.querySelector(`[data-swarm-item="${id}"]`)
const line = (pane, id = 'sw1') => item(pane, id).querySelector('[data-row-conversation]')
const shown = (pane) => textOf(pane.querySelector('[data-swarm-title]')) || null
const opened = (env) => env.fake.openedSessions.map((call) => call.sessionId)

test('the title of the conversation is a line above the title of the Swarm, quieter, cut on one line and whole in its tooltip', async () => {
  for (const [language, name] of [
    ['en', `Open the conversation: ${LONG}`],
    ['pt-BR', `Abrir a conversa: ${LONG}`],
  ]) {
    const { pane } = await openList({ sw1: LONG, sw3: 'Roof talk' }, { language })
    const chat = line(pane)
    assert.equal(chat.tagName, 'BUTTON', language)
    assert.equal(textOf(chat), LONG, `${language}: the whole title is in the text`)
    assert.equal(chat.getAttribute('title'), name, `${language}: tooltip`)
    assert.equal(chat.getAttribute('aria-label'), name, `${language}: accessible name, which has the text on screen in it`)
    const text = chat.querySelector('span')
    assert.deepEqual([text.style.whiteSpace, text.style.overflow, text.style.textOverflow], ['nowrap', 'hidden', 'ellipsis'], language)
    assert.equal(chat.style.fontSize, '0.75rem', `${language}: smaller than the Swarm title`)
    assert.equal(chat.style.color, 'var(--ui-text-secondary)', `${language}: quiet ink`)
    assert.ok(chat.compareDocumentPosition(row(pane)) & 4, `${language}: before the row, on screen and for Tab`)
    assert.equal(textOf(line(pane, 'sw3')), 'Roof talk', `${language}: a closed Swarm has one too`)
    await cleanup()
  }
})

test('the row has two buttons, neither inside the other', async () => {
  const { pane } = await openList({ sw1: 'Garden talk' })
  const controls = [...item(pane).querySelectorAll('button, a, [tabindex], [role="button"]')]
  assert.equal(controls.length, 2)
  assert.equal(controls.some((a) => controls.some((b) => a !== b && a.contains(b))), false)
  assert.equal(controls.every((el) => el.tagName === 'BUTTON' && el.type === 'button' && !el.disabled && el.tabIndex === 0), true)
  assert.equal(item(pane).hasAttribute('tabindex') || item(pane).hasAttribute('role'), false, 'the box around them is no control')
})

test('a click on the line opens the conversation and not the Swarm', async () => {
  const { env, pane } = await openList({ sw2: 'Fence talk' })
  env.fake.focusChat('another-chat')
  let shownAtOpen = 'not asked'
  env.fake.onOpenSession = () => {
    shownAtOpen = shown(pane)
  }
  await click(line(pane, 'sw2').querySelector('span'))
  assert.deepEqual(env.fake.openedSessions, [{ sessionId: 'chat-sw2', options: {} }])
  assert.equal(shownAtOpen, null, 'the click itself chose no Swarm')
  assert.equal(shown(pane), 'Paint the fence', 'the pane then follows the chat in focus, as always')
})

test('a click anywhere else on the row opens the Swarm and no conversation', async () => {
  for (const [what, target] of [
    ['the row', (pane) => row(pane)],
    ['the title of the Swarm', (pane) => row(pane).querySelector('span span')],
    ['the space beside the line', (pane) => item(pane)],
  ]) {
    const { env, pane } = await openList({ sw1: 'Garden talk' })
    await click(target(pane))
    await env.tick()
    assert.equal(shown(pane), 'Water the garden', what)
    assert.deepEqual(opened(env), [], what)
    await cleanup()
  }
})

test('the conversation opens at the connection and profile of the list', async () => {
  const { env, pane } = await openList({ sw1: 'Garden talk' })
  env.fake.roster = [{ connectionId: 'far', profiles: ['work'] }, { connectionId: 'near', profiles: ['default'] }]
  env.fake.connectionId.set('near')
  env.fake.focusedSessionOwner.set({ connectionId: 'far', profile: 'work' })
  env.fake.focusChat('another-chat')
  await env.tick()
  await env.tick()
  await click(line(pane))
  assert.deepEqual(
    env.fake.openedSessions.map(({ sessionId, options }) => [sessionId, options.route?.connectionId, options.route?.profile]),
    [['chat-sw1', 'far', 'work']],
  )
})

test('a list of the owner before opens nothing', async () => {
  const { env, pane } = await openList({ sw1: 'Garden talk' })
  const chat = line(pane)
  // The host moved without a word to the pane: its atom tells nobody.
  const { host } = await loadFakeSdk()
  const { get } = host.state.profile
  host.state.profile.get = () => 'work'
  try {
    await click(chat)
    assert.deepEqual(opened(env), [])
  } finally {
    host.state.profile.get = get
  }
})

test('a conversation that cannot be opened gets the notice that the Lead link has', async () => {
  const { env, pane } = await openList({ sw1: 'Garden talk' })
  env.fake.onOpenSession = () => {
    throw new Error('gone')
  }
  await click(line(pane))
  assert.equal(textOf(pane.querySelector('[data-pane-notice]')), 'Could not open the Lead session.')
  assert.equal(shown(pane), null, 'still the list')
})

test('a renamed conversation shows its new title, and the keyboard focus stays on the row when the line comes or goes', async () => {
  const { env, pane } = await openList({ sw1: 'Untitled' })
  row(pane).focus()
  const focused = () => document.activeElement?.getAttribute('data-swarm-row') ?? null
  await env.rename('sw1', 'Garden talk')
  assert.equal(textOf(line(pane)), 'Garden talk')
  await env.rename('sw1', null)
  assert.equal(absent(item(pane), '[data-row-conversation]'), true)
  assert.equal(focused(), 'sw1')
  await env.rename('sw1', 'Garden talk')
  assert.equal(focused(), 'sw1')
})

test('without a title, and with a backend that sends none, the row is the one button of before', async () => {
  for (const titles of [{}, { sw1: null }, { sw1: '' }, { sw1: '   ' }, { sw1: 7 }]) {
    const { env, pane } = await openList(titles)
    const label = JSON.stringify(titles)
    assert.equal(absent(pane, '[data-row-conversation]'), true, label)
    assert.equal(item(pane).querySelectorAll('button').length, 1, label)
    assert.equal(row(pane).style.padding, '0.5rem 0.25rem', `${label}: its old space`)
    await click(row(pane))
    await env.tick()
    assert.equal(shown(pane), 'Water the garden', label)
    await cleanup()
  }
})

test('on a host that cannot open a conversation the line is plain text, and a click on it opens the Swarm', async () => {
  const { host } = await loadFakeSdk()
  const { openSession } = host
  host.openSession = undefined
  try {
    const { env, pane } = await openList({ sw1: LONG })
    const text = line(pane)
    assert.equal(text.tagName, 'SPAN')
    assert.equal(textOf(text), LONG)
    assert.equal(text.getAttribute('title'), LONG)
    assert.equal(absent(text, 'svg'), true, 'no mark of a link')
    assert.equal(item(pane).querySelectorAll('button').length, 1)
    await click(text)
    await env.tick()
    assert.equal(shown(pane), 'Water the garden')
  } finally {
    host.openSession = openSession
  }
})
