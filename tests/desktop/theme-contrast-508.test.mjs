import assert from 'node:assert/strict'
import { test } from 'node:test'

import { DESKTOP_THEME_DATA, resolveCssColor, withDesktopTheme } from './theme-contrast.mjs'

const classic = DESKTOP_THEME_DATA.modes.find((mode) => mode.id === 'classic-light')
const green = () => resolveCssColor('var(--ui-green)', document.body).join(',')

test('the done mark resolves the built colour instead of the source token', () => {
  const css = '@layer base{:root{--ui-green:#010203}}'
  assert.equal(withDesktopTheme(classic, green, css), '1,2,3,1')
})

test('a missing built mark token is named, not filled from source', () => {
  assert.throws(() => withDesktopTheme(classic, green, ':root{--ui-base:#fff}'), /--ui-green/)
})

test('the helper identifies the built declarations used by the marks', () => {
  assert.equal(DESKTOP_THEME_DATA.builtProperties?.has('--ui-green'), true)
})

test('the redesigned dark runtime seed overrides the built light default', () => {
  const dark = DESKTOP_THEME_DATA.modes.find((mode) => mode.id === 'redesigned-dark')
  const css = ':root{--theme-background-seed:#fff;--ui-bg-chrome:var(--theme-background-seed)}'
  withDesktopTheme(dark, (sourceOf) => {
    assert.equal(resolveCssColor('var(--ui-bg-chrome)', document.body).join(','), '7,7,26,1')
    assert.equal(sourceOf('--theme-background-seed'), 'runtime seed')
    assert.equal(sourceOf('--ui-bg-chrome'), 'built CSS')
  }, css)
})

test('a missing Portal mark colour cannot hide behind the Classic fallback', () => {
  const portal = DESKTOP_THEME_DATA.modes.find((mode) => mode.id === 'redesigned-light')
  const attention = () => resolveCssColor('var(--portal-status-attention, var(--ui-status-warning))', document.body)
  assert.throws(() => withDesktopTheme(portal, attention, ':root{--ui-status-warning:#123}'), /--portal-status-attention/)
})
