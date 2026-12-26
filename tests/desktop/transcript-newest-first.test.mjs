// A Member's transcript shows its newest line first. The fetch cursor, the held rows and each row's
// identity stay chronological; only the rendered order flips. The omitted-rows notice sits after the
// oldest shown line, the Running and Finished labels sit at the newest edge, and lines that arrive
// above a reader who scrolled down keep that reader's place and focus.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import { act, button, cleanup, click, fakeGateway, member, memberRow, openMembers, run, textOf } from './harness.mjs'

let restoreLayout = null
afterEach(async () => {
  await cleanup()
  restoreLayout?.()
  restoreLayout = null
})

const members = [
  member('coordinator', { role: 'coordinator', status: 'queued', rule: 'awaiting_start' }),
  member('impl-1', { option_hint: 'code', subagent_id: 'sa-1', child_session_id: 'child-1' }),
]
const runs = [run('impl-1', { subagent_id: 'sa-1' })]

const line = (text, timestamp) => ({ role: 'assistant', text, timestamp, row_kind: 'message' })
const lines = (count, from = 0) => Array.from({ length: count }, (_, i) => line(`line-${from + i}`, 1_800_000_000 + from + i))

async function openTranscript(gateway) {
  const { env, pane } = await openMembers({ gateway, swarm: { members, runs } })
  await click(button(memberRow(pane, 'impl-1'), 'Transcript'))
  return { env, pane, panel: () => pane.querySelector('[data-transcript]') }
}

const rowEls = (pane) => [...pane.querySelectorAll('[data-transcript-row]')]
/** The text of each shown row's body, top to bottom. */
const shownLines = (pane) => rowEls(pane).map((row) => textOf(row.lastElementChild))
const follows = (a, b) => Boolean(a.compareDocumentPosition(b) & 4)

/**
 * The panel's direct children in the order they are drawn: flex `order` first, then DOM order,
 * each named by what it is.
 */
function drawnOrder(panel) {
  const named = [...panel.children].map((el, index) => {
    let name = 'other'
    if (el.getAttribute('role') === 'status') name = 'status'
    else if (el.hasAttribute('data-transcript-omitted')) name = 'omitted'
    else if (el.querySelector('[data-transcript-row]')) name = 'rows'
    return { name, order: Number(el.style.order || 0), index, text: textOf(el) }
  })
  return named
    .filter((el) => el.name !== 'other' && el.text)
    .sort((a, b) => a.order - b.order || a.index - b.index)
    .map((el) => el.name)
}

test('lines render newest first while the fetch stays oldest-first on the held cursor', async () => {
  const gateway = fakeGateway().child('sa-1', { rows: lines(3), running: true })
  const { env, pane } = await openTranscript(gateway)
  assert.deepEqual(shownLines(pane), ['line-2', 'line-1', 'line-0'])

  const kept = rowEls(pane).find((row) => textOf(row).includes('line-2'))
  kept.setAttribute('data-probe', 'kept')
  gateway.append('sa-1', ...lines(2, 3))
  await env.tick()
  assert.deepEqual(shownLines(pane), ['line-4', 'line-3', 'line-2', 'line-1', 'line-0'])
  assert.equal(pane.querySelector('[data-probe="kept"]') !== null, true, 'an already shown line keeps its row')
  assert.equal(textOf(pane.querySelector('[data-probe="kept"]')).includes('line-2'), true)

  const asked = env.fake.requests.filter((r) => r.method === 'session.transcript').map((r) => [r.params.order, r.params.cursor])
  assert.deepEqual(asked, [
    ['oldest', null],
    ['oldest', 'cursor:lead-session:sa-1:oldest:3'],
  ])
})

test('the omitted-rows notice sits after the oldest shown line', async () => {
  const gateway = fakeGateway().child('sa-1', { rows: lines(350), running: false })
  const { pane, panel } = await openTranscript(gateway)
  const shown = shownLines(pane)
  assert.equal(shown.length, 300)
  assert.equal(shown[0], 'line-349', 'the newest line is first')
  assert.equal(shown.at(-1), 'line-50', 'the oldest kept line is last')
  const omitted = pane.querySelector('[data-transcript-omitted]')
  assert.equal(omitted !== null, true, 'the notice is shown')
  assert.match(textOf(omitted), /\b50\b/)
  assert.equal(follows(rowEls(pane).at(-1), omitted), true, 'the notice follows the oldest shown line')
  assert.deepEqual(drawnOrder(panel()), ['status', 'rows', 'omitted'])
})

for (const [language, words] of [
  ['en', { btn: 'Transcript', running: /Running/, finished: /Finished\./ }],
  ['pt-BR', { btn: 'Transcrição', running: /Em execução/, finished: /Concluído\./ }],
]) {
  test(`${language}: the Running and Finished labels sit at the newest edge, above the newest line`, async () => {
    const gateway = fakeGateway().child('sa-1', { rows: lines(2), running: true })
    const { env, pane } = await openMembers({ language, gateway, swarm: { members, runs } })
    await click(button(memberRow(pane, 'impl-1'), words.btn))
    const panel = () => pane.querySelector('[data-transcript]')
    const status = () => panel().querySelector('[role="status"]')
    assert.match(textOf(status()), words.running)
    assert.deepEqual(drawnOrder(panel()), ['status', 'rows'])

    gateway.append('sa-1', line('last word', 1_800_000_100))
    gateway.finish('sa-1')
    await env.tick()
    assert.match(textOf(status()), words.finished)
    assert.equal(shownLines(pane)[0], 'last word', 'the last line of the Run is first')
    assert.deepEqual(drawnOrder(panel()), ['status', 'rows'], 'Finished sits where the Run ended, above its last line')
  })
}

// -- Reading place: a small layout for the Members tab body -----------------------------------------
//
// JSDOM has no layout. The Members tab body (`[role="tabpanel"]`) gets a viewport of VIEW px and a
// clamped `scrollTop`; the panel's header takes HEAD px and each transcript row ROW px, in DOM order.
const VIEW = 300
const HEAD = 120
const ROW = 100

function fakeTranscriptLayout() {
  const proto = window.HTMLElement.prototype
  const keys = ['scrollTop', 'clientHeight', 'scrollHeight', 'getBoundingClientRect']
  const saved = keys.map((key) => [key, Object.getOwnPropertyDescriptor(proto, key) ?? Object.getOwnPropertyDescriptor(window.Element.prototype, key)])
  const original = Object.fromEntries(saved)
  const tops = new WeakMap()
  const isBody = (el) => el.getAttribute?.('role') === 'tabpanel'
  const rowsIn = (body) => [...body.querySelectorAll('[data-transcript-row]')]
  const contentHeight = (body) => HEAD + rowsIn(body).length * ROW
  const maxTop = (body) => Math.max(0, contentHeight(body) - VIEW)
  const rect = (top, height) => ({ top, bottom: top + height, left: 0, right: 0, width: 0, height, x: 0, y: top })
  Object.defineProperty(proto, 'scrollTop', {
    configurable: true,
    get() {
      return isBody(this) ? Math.min(maxTop(this), tops.get(this) ?? 0) : 0
    },
    set(value) {
      if (isBody(this)) tops.set(this, Math.min(maxTop(this), Math.max(0, Number(value) || 0)))
    },
  })
  Object.defineProperty(proto, 'clientHeight', {
    configurable: true,
    get() {
      return isBody(this) ? VIEW : (original.clientHeight?.get?.call(this) ?? 0)
    },
  })
  Object.defineProperty(proto, 'scrollHeight', {
    configurable: true,
    get() {
      return isBody(this) ? contentHeight(this) : (original.scrollHeight?.get?.call(this) ?? 0)
    },
  })
  proto.getBoundingClientRect = function getBoundingClientRect() {
    if (isBody(this)) return rect(0, VIEW)
    const body = this.closest?.('[role="tabpanel"]')
    if (body && this.hasAttribute('data-transcript-row')) {
      return rect(HEAD + rowsIn(body).indexOf(this) * ROW - body.scrollTop, ROW)
    }
    return original.getBoundingClientRect?.value?.call(this) ?? rect(0, 0)
  }
  restoreLayout = () => {
    for (const [key, descriptor] of saved) {
      if (descriptor) Object.defineProperty(proto, key, descriptor)
      else delete proto[key]
    }
  }
}

const tabBody = (pane) => pane.querySelector('[role="tabpanel"]')
async function scrollBody(pane, top) {
  await act(async () => {
    tabBody(pane).scrollTop = top
    tabBody(pane).dispatchEvent(new window.Event('scroll'))
  })
}
const topOf = (pane, text) => rowEls(pane).find((row) => textOf(row.lastElementChild) === text).getBoundingClientRect().top

test('lines that arrive above a reader who scrolled down keep the line being read in place, and focus stays', async () => {
  fakeTranscriptLayout()
  const gateway = fakeGateway().child('sa-1', { rows: lines(10), running: true })
  const { env, pane, panel } = await openTranscript(gateway)
  const focused = document.activeElement
  assert.equal(focused?.closest('[data-transcript]') !== null, true, 'focus sits inside the panel')
  await scrollBody(pane, 450)
  const before = topOf(pane, 'line-5')
  assert.equal(before > -ROW && before < VIEW, true, `line-5 is on screen (${before})`)

  gateway.append('sa-1', ...lines(3, 10))
  await env.tick()
  assert.equal(shownLines(pane)[0], 'line-12', 'the new lines are at the top')
  assert.equal(topOf(pane, 'line-5'), before, 'the line being read did not move')
  assert.equal(tabBody(pane).scrollTop, 450 + 3 * ROW)
  assert.equal(document.activeElement === focused, true, 'focus did not move')
  assert.equal(panel() !== null, true)
})

test('a reader at the top sees arriving lines at the top', async () => {
  fakeTranscriptLayout()
  const gateway = fakeGateway().child('sa-1', { rows: lines(10), running: true })
  const { env, pane } = await openTranscript(gateway)
  assert.equal(tabBody(pane).scrollTop, 0)
  gateway.append('sa-1', ...lines(2, 10))
  await env.tick()
  assert.equal(tabBody(pane).scrollTop, 0, 'the view stays at the newest edge')
  assert.equal(topOf(pane, 'line-11'), HEAD, 'the newest line is the first one under the header')
})
