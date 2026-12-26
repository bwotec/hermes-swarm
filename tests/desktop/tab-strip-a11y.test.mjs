// Named tablist, labelled tabpanels in every state, count accessible names, and busy first load.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'
import { act, button, cleanup, click, member, openPane, settle, setup, textOf } from './harness.mjs'

afterEach(cleanup)

const TAB_KEYS = ['overview', 'board', 'decisions', 'members', 'graph', 'history']
const roster = (n) => [member('coordinator', { role: 'coordinator' }), ...Array.from({ length: n }, (_, i) => member(`impl-${i + 1}`))]
const posts = (n) => Array.from({ length: n }, (_, i) => ({ author: 'coordinator', text: `post ${i + 1}` }))
const tabEl = (pane, key) => pane.querySelector(`[role="tab"][data-tab="${key}"]`)

async function openSwarm({ language = 'en', workerCount = 2, postCount = 3 } = {}) {
  const env = await setup({ language, swarms: [{ id: 'sw1', title: 'Ship tab strip', members: roster(workerCount), posts: posts(postCount) }] })
  const pane = await openPane(env)
  await click(button(pane, /Ship tab strip/))
  await env.tick()
  return { env, pane }
}

function assertActivePanel(pane, expectedKey, ctx = expectedKey) {
  const tab = tabEl(pane, expectedKey)
  assert.equal(tab !== null, true, `${ctx}: tab exists`)
  assert.equal(tab.getAttribute('aria-selected'), 'true', `${ctx}: tab is selected`)
  const tabId = tab.getAttribute('id') ?? ''
  const controlsId = tab.getAttribute('aria-controls') ?? ''
  assert.equal(tabId.length > 0, true, `${ctx}: tab has non-empty id`)
  assert.equal(controlsId.length > 0, true, `${ctx}: tab has non-empty aria-controls`)
  const doc = pane.ownerDocument
  const panel = doc.getElementById(controlsId)
  assert.equal(panel !== null && pane.contains(panel), true, `${ctx}: aria-controls resolves inside pane`)
  assert.equal(panel.getAttribute('role'), 'tabpanel', `${ctx}: controlled element has role="tabpanel"`)
  const panelCount = pane.querySelectorAll('[role="tabpanel"]').length
  assert.equal(panelCount, 1, `${ctx}: single rendered tabpanel`)
  const labelledBy = panel.getAttribute('aria-labelledby') ?? ''
  assert.equal(labelledBy, tabId, `${ctx}: aria-labelledby matches tab id`)
  assert.equal(doc.getElementById(labelledBy) === tab, true, `${ctx}: aria-labelledby resolves back to tab`)
  return panel
}

function holdFirstDetail(env, id = 'sw1') {
  const orig = env.backend.handle
  let resolveHeld = null
  let heldCount = 0
  env.backend.handle = (requestPath, opts) => {
    if (requestPath === `/swarms/${id}` && heldCount === 0) {
      heldCount += 1
      const answer = orig(requestPath, opts)
      return new Promise((resolve) => { resolveHeld = () => resolve(answer) })
    }
    return orig(requestPath, opts)
  }
  return {
    held: () => heldCount,
    async release(inFlight) {
      env.backend.handle = orig
      const go = resolveHeld
      resolveHeld = null
      await act(async () => { go?.(); await Promise.allSettled(inFlight) })
      await settle()
    },
  }
}

test('tablist has an accessible name in en and pt-BR', async () => {
  for (const [language, expected] of [['en', 'Swarm sections'], ['pt-BR', 'Seções do Swarm']]) {
    const { pane } = await openSwarm({ language })
    const tablist = pane.querySelector('[role="tablist"]')
    assert.equal(tablist !== null, true, `${language}: tablist exists`)
    assert.equal(tablist.getAttribute('aria-label'), expected, `${language}: tablist aria-label`)
    await cleanup()
  }
})

test('Board and Members count names cover plural, singular and zero in en and pt-BR; other tabs omit count labels', async () => {
  const cases = [
    ['en', 'Members', 3, 'Board, 3 posts', 2, 'Members, 2 slots, Lead excluded'],
    ['en', 'Members', 1, 'Board, 1 post', 1, 'Members, 1 slot, Lead excluded'],
    ['en', 'Members', 0, 'Board, 0 posts', 0, 'Members, 0 slots, Lead excluded'],
    ['pt-BR', 'Membros', 3, 'Board, 3 posts', 2, 'Membros, 2 vagas, sem contar o Lead'],
    ['pt-BR', 'Membros', 1, 'Board, 1 post', 1, 'Membros, 1 vaga, sem contar o Lead'],
    ['pt-BR', 'Membros', 0, 'Board, 0 posts', 0, 'Membros, 0 vagas, sem contar o Lead'],
  ]
  for (const [language, membersWord, postCount, boardLabel, workerCount, membersLabel] of cases) {
    const { pane } = await openSwarm({ language, postCount, workerCount })
    const boardTab = tabEl(pane, 'board')
    const membersTab = tabEl(pane, 'members')
    assert.equal(textOf(boardTab), `Board ${postCount}`, `${language}: visible Board text`)
    assert.equal(boardTab.getAttribute('aria-label'), boardLabel, `${language}: Board aria-label (${postCount})`)
    assert.equal(textOf(membersTab), `${membersWord} ${workerCount}`, `${language}: visible Members text`)
    assert.equal(membersTab.getAttribute('aria-label'), membersLabel, `${language}: Members aria-label (${workerCount})`)
    for (const key of ['overview', 'decisions', 'graph', 'history']) {
      assert.equal(tabEl(pane, key).getAttribute('aria-label'), null, `${language}: ${key} omits count aria-label`)
      assert.doesNotMatch(textOf(tabEl(pane, key)), /\d|post|slot|vaga|lead/i, `${language}: ${key} has no count words`)
    }
    await cleanup()
  }
})

test('all six tabs carry distinct aria-controls ids and selecting each renders its labelled tabpanel', async () => {
  const { pane } = await openSwarm()
  const ids = TAB_KEYS.map((key) => tabEl(pane, key)?.getAttribute('id') ?? '')
  const controls = TAB_KEYS.map((key) => tabEl(pane, key)?.getAttribute('aria-controls') ?? '')
  assert.equal(ids.every((id) => id.length > 0), true, 'every tab has a non-empty id')
  assert.equal(controls.every((id) => id.length > 0), true, 'every tab has a non-empty aria-controls')
  assert.equal(new Set(ids).size, TAB_KEYS.length, 'tab ids are distinct')
  assert.equal(new Set(controls).size, TAB_KEYS.length, 'aria-controls panel ids are distinct')
  assert.equal(new Set([...ids, ...controls]).size, TAB_KEYS.length * 2, 'tab ids and panel ids do not collide')
  for (const key of TAB_KEYS) {
    await click(tabEl(pane, key))
    const panel = assertActivePanel(pane, key)
    assert.equal(panel.getAttribute('aria-busy'), null, `${key}: loaded panel is not busy`)
  }
})

test('error state stays inside a labelled tabpanel controlled by the selected tab with the alert inside', async () => {
  const { env, pane } = await openSwarm()
  env.backend.removeSwarm('sw1')
  for (let i = 0; i < 3; i += 1) await env.tick()
  for (const key of ['overview', 'board']) {
    if (key !== 'overview') await click(tabEl(pane, key))
    const panel = assertActivePanel(pane, key, `error ${key}`)
    assert.equal(panel.getAttribute('aria-busy'), null, `error ${key}: not busy`)
    const alert = panel.querySelector('[role="alert"]')
    assert.equal(alert !== null, true, `error ${key}: alert inside tabpanel`)
    assert.match(textOf(alert), /was not found/)
  }
})

test('first load marks the active tabpanel busy with a status line until the first detail response settles', async () => {
  for (const [language, loadingText] of [['en', 'Opening this Swarm…'], ['pt-BR', 'Abrindo este Swarm…']]) {
    const env = await setup({ language, swarms: [{ id: 'sw1', title: 'Ship tab strip', members: roster(1), posts: posts(1) }] })
    const pane = await openPane(env)
    const detail = holdFirstDetail(env, 'sw1')
    await click(button(pane, /Ship tab strip/))
    const inFlight = env.liveTimeouts().map((timer) => ((timer.live = false), timer.fn()))
    await settle()
    try {
      assert.equal(detail.held(), 1, `${language}: first detail GET is held`)
      const loadingPanel = assertActivePanel(pane, 'overview', `${language} loading`)
      const busy = loadingPanel.querySelector('[aria-busy="true"]')
      assert.equal(busy !== null, true, `${language}: the loading region inside the panel has aria-busy="true"`)
      const statuses = [...loadingPanel.querySelectorAll('[role="status"]')]
      assert.equal(statuses.length, 1, `${language}: one status element inside loading panel`)
      assert.equal(busy.contains(statuses[0]) || statuses[0].closest('[aria-busy="true"]') !== null, false, `${language}: the status sits outside the busy region`)
      assert.equal(textOf(statuses[0]), loadingText, `${language}: loading status text`)
      assert.equal(statuses[0].getAttribute('aria-live'), null, `${language}: loading status omits explicit aria-live`)
      await detail.release(inFlight)
      const loadedPanel = assertActivePanel(pane, 'overview', `${language} loaded`)
      assert.equal(loadedPanel.getAttribute('aria-busy'), null, `${language}: aria-busy cleared after first load`)
      assert.equal(loadedPanel.querySelector('[aria-busy="true"]') === null, true, `${language}: no busy region left after first load`)
      const remaining = [...loadedPanel.querySelectorAll('[role="status"]')].map(textOf)
      assert.equal(remaining.includes(loadingText), false, `${language}: loading status removed after first load`)
      assert.equal(textOf(loadedPanel).includes(loadingText), false, `${language}: loading text gone after first load`)
    } finally {
      await detail.release(inFlight)
    }
    await cleanup()
  }
})
