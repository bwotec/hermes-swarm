// The loading line of a Swarm's first open is a live region a reader can announce: it sits outside
// every aria-busy subtree, and it is in the document before its text arrives. No screen reader runs
// here, so this proves the markup and the order of DOM changes, not speech.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'
import { act, button, cleanup, click, member, openPane, settle, setup, textOf } from './harness.mjs'

afterEach(cleanup)

const LOADING = [['en', 'Opening this Swarm…'], ['pt-BR', 'Abrindo este Swarm…']]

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

/** Open the Swarm with its first detail GET held, recording every DOM change under the pane. */
async function openLoading(language) {
  const env = await setup({
    language,
    swarms: [{ id: 'sw1', title: 'Ship tab strip', members: [member('coordinator', { role: 'coordinator' }), member('impl-1')], posts: [{ text: 'first' }] }],
  })
  const pane = await openPane(env)
  const detail = holdFirstDetail(env, 'sw1')
  const records = []
  const observer = new pane.ownerDocument.defaultView.MutationObserver((batch) => records.push(...batch))
  observer.observe(pane, { subtree: true, childList: true, characterData: true })
  await click(button(pane, /Ship tab strip/))
  const inFlight = env.liveTimeouts().map((timer) => ((timer.live = false), timer.fn()))
  await settle()
  records.push(...observer.takeRecords())
  return { env, pane, detail, inFlight, records, observer }
}

/** How many DOM changes put text into `status` after `status` was already in the pane. */
function textArrivalsInside(status, records) {
  return records.filter((record) => {
    if (record.type === 'characterData') return status.contains(record.target)
    return status.contains(record.target) && [...record.addedNodes].some((node) => node.nodeType === 3 && node.data.length > 0)
  }).length
}

test('the loading status sits outside every aria-busy subtree while the first detail is pending (en and pt-BR)', async () => {
  for (const [language, loadingText] of LOADING) {
    const { pane, detail, inFlight, observer } = await openLoading(language)
    try {
      assert.equal(detail.held(), 1, `${language}: first detail GET is held`)
      const statuses = [...pane.querySelectorAll('[role="status"]')].filter((el) => textOf(el) === loadingText)
      assert.equal(statuses.length, 1, `${language}: one loading status in the pane`)
      const status = statuses[0]
      assert.equal(status.closest('[aria-busy="true"]') === null, true, `${language}: no aria-busy="true" element contains the loading status`)
      assert.equal(status.closest('[aria-hidden="true"]') === null, true, `${language}: the loading status is not aria-hidden`)
      assert.equal(status.closest('[role="tabpanel"]') !== null, true, `${language}: the loading status stays inside the tabpanel`)
      const busy = pane.querySelector('[role="tabpanel"] [aria-busy="true"]')
      assert.equal(busy !== null, true, `${language}: the loading region inside the tabpanel is still marked busy`)
      assert.equal(busy.contains(status), false, `${language}: the busy region does not cover the status`)
      assert.equal(busy.querySelector('[data-loading-placeholder]') !== null, true, `${language}: the busy region holds the placeholder`)
    } finally {
      observer.disconnect()
      await detail.release(inFlight)
    }
    await cleanup()
  }
})

test('the loading status is in the pane before its text arrives, gets it once, and is removed after the first detail response (en and pt-BR)', async () => {
  for (const [language, loadingText] of LOADING) {
    const { pane, detail, inFlight, records, observer } = await openLoading(language)
    try {
      const status = [...pane.querySelectorAll('[role="status"]')].find((el) => textOf(el) === loadingText)
      assert.equal(status !== undefined, true, `${language}: loading status shows its text`)
      assert.equal(textArrivalsInside(status, records), 1, `${language}: the text arrived exactly once, after the status was in the pane`)
      await detail.release(inFlight)
      const panel = pane.querySelector('[role="tabpanel"]')
      assert.equal(textOf(panel).includes(loadingText), false, `${language}: loading text gone after the first detail response`)
      assert.equal(pane.ownerDocument.contains(status), false, `${language}: loading status removed after the first detail response`)
      assert.equal(pane.querySelector('[role="tabpanel"] [aria-busy="true"]') === null, true, `${language}: nothing stays busy after the first detail response`)
    } finally {
      observer.disconnect()
      await detail.release(inFlight)
    }
    await cleanup()
  }
})
