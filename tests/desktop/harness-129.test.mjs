import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'
import { cleanup, click, fakeFeedLayout } from './harness.mjs'
import { fourThreadSwarm, openGraph } from './colony-port.mjs'

afterEach(cleanup)

test('feed row geometry follows the viewport scroll offset supplied by a layered layout', () => {
  fakeFeedLayout({ postHeight: 100 })
  const feed = document.createElement('div')
  feed.setAttribute('data-board-feed', '')
  feed.append(document.createElement('article'), document.createElement('article'))
  // A docked bar changes the viewport and supplies its own clamped scroll position.
  Object.defineProperty(feed, 'scrollTop', { get: () => 24 })
  assert.equal(feed.lastElementChild.getBoundingClientRect().top, 76)
})

test('computed styles agree with native jsdom on every Colony, Members, Overview and Board element', async () => {
  const swarm = {
    ...fourThreadSwarm(),
    posts: [{ author: 'alpha-1', text: 'First' }, { author: 'alpha-1', text: 'See #1', refs: [1] }],
  }
  const cleanups = []
  const frame = document.body.appendChild(document.createElement('iframe'))
  let copy
  try {
    const { pane } = await openGraph(swarm, cleanups)
    pane.style.lineHeight = '1.3'
    for (const tab of ['graph', 'members', 'overview', 'board']) {
      const button = pane.querySelector(`[data-tab="${tab}"]`)
      await click(button)
      assert.equal(button.getAttribute('aria-selected'), 'true')
      if (tab === 'graph') assert.equal(pane.querySelectorAll('[data-colony-svg]').length, 1)
      if (tab === 'board') assert.equal(pane.querySelectorAll('[data-post-body]').length, 2)
      // Use a fresh node for each side. jsdom caches computed declarations and can
      // serialize an unset padding differently on a second read of the same node.
      copy = pane.cloneNode(true)
      pane.after(copy)
      const originals = [pane, ...pane.querySelectorAll('*')]
      for (const [i, el] of [copy, ...copy.querySelectorAll('*')].entries()) {
        const native = frame.contentWindow.getComputedStyle(originals[i])
        const actual = getComputedStyle(el)
        for (const [key, name] of [['lineHeight', 'line-height'], ['paddingTop', 'padding-top'], ['paddingBottom', 'padding-bottom']]) {
          const expected = native[key]
          assert.equal(actual[key], expected, `${tab}: ${el.tagName}.${key} ${el.style?.cssText}`)
          assert.equal(actual.getPropertyValue(name), native.getPropertyValue(name), `${tab}: ${el.tagName} ${name}`)
        }
      }
      copy.remove()
    }
  } finally {
    copy?.remove()
    frame.remove()
    await cleanup()
    for (const restore of cleanups.reverse()) restore()
  }
})

test('unknown reads, pseudo-elements and stylesheet rules use jsdom', () => {
  const el = document.body.appendChild(document.createElement('div'))
  const sheet = document.createElement('style')
  try {
    el.setAttribute('data-post-body', '')
    el.style.lineHeight = '1.45'
    el.style.display = 'grid'
    const style = getComputedStyle(el)
    assert.equal(style.display, 'grid')
    assert.equal(style.getPropertyValue('display'), 'grid')
    assert.throws(() => getComputedStyle(el, '::part(item)'), TypeError)
    el.style.paddingTop = '2px'
    sheet.textContent = 'div { padding-top: 7px !important }'
    document.head.append(sheet)
    assert.equal(getComputedStyle(el).paddingTop, '7px')
  } finally {
    el.remove()
    sheet.remove()
  }
})
test('held computed styles match jsdom after inline changes, including the first fallback read', () => {
  const frame = document.body.appendChild(document.createElement('iframe'))
  const post = document.body.appendChild(document.createElement('div'))
  try {
    post.dataset.postBody = ''
    post.style.cssText = 'line-height: 1.45; padding: 2px 0 3px; display: grid'
    const native = frame.contentWindow.getComputedStyle(post)
    const held = getComputedStyle(post)
    assert.equal(held.lineHeight, native.lineHeight)
    post.style.cssText = 'line-height: 1.9; padding: 8px; display: flex'
    const fresh = getComputedStyle(post)
    const updated = frame.contentWindow.getComputedStyle(post)
    for (const key of ['lineHeight', 'paddingTop', 'paddingBottom', 'display']) {
      assert.equal(held[key], native[key], `held ${key}`)
      assert.equal(fresh[key], updated[key], `fresh ${key}`)
    }
    assert.equal(held.getPropertyValue('padding-top'), native.getPropertyValue('padding-top'))
  } finally {
    post.remove()
    frame.remove()
  }
})
