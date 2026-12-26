// The pane's one time formatter: short times, hover timestamps and durations, in both languages.
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { pathToFileURL } from 'node:url'

import { PLUGIN_PATH } from './harness.mjs'

const { formatShortTime, formatFullTime, formatDuration } = await import(pathToFileURL(PLUGIN_PATH).href)

// 1_800_000_001 is 2027-01-15 05:00:01 in the harness zone (UTC-3).
const AT = 1_800_000_001
const SAME_DAY_LATER = AT + 18 * 3600 // 23:00:01 the same day
const NEXT_DAY = AT + 19 * 3600 // 00:00:01 the next day

test('a short time is the hour only on the same day and carries the date on another day', () => {
  assert.equal(formatShortTime(AT, AT, 'en'), '5:00 AM')
  assert.equal(formatShortTime(AT, SAME_DAY_LATER, 'en'), '5:00 AM')
  assert.equal(formatShortTime(AT, NEXT_DAY, 'en'), '1/15/27, 5:00 AM')
  assert.equal(formatShortTime(AT, AT, 'pt-BR'), '05:00')
  assert.equal(formatShortTime(AT, NEXT_DAY, 'pt-BR'), '15/01/2027, 05:00')
  assert.equal(formatShortTime(NEXT_DAY, AT, 'en'), '1/16/27, 12:00 AM', 'a time ahead of now on another day')
})

test('the hover timestamp has the date and the seconds', () => {
  assert.equal(formatFullTime(AT, 'en'), 'Jan 15, 2027, 5:00:01 AM')
  assert.equal(formatFullTime(AT, 'pt-BR'), '15 de jan. de 2027, 05:00:01')
})

test('a live duration is mm:ss under one hour and h min from one hour on', () => {
  for (const language of ['en', 'pt-BR']) {
    assert.equal(formatDuration(AT, AT, language), '00:00')
    assert.equal(formatDuration(AT, AT + 7, language), '00:07')
    assert.equal(formatDuration(AT, AT + 247.9, language), '04:07')
    assert.equal(formatDuration(AT, AT + 3599, language), '59:59')
    assert.equal(formatDuration(AT, AT + 3600, language), '1 h 00 min')
    assert.equal(formatDuration(AT, AT + 3900, language), '1 h 05 min')
    assert.equal(formatDuration(AT, AT + 26 * 3600 + 59, language), '26 h 00 min')
  }
})

test('a Graph or Replay duration is s, min s or h min', () => {
  for (const language of ['en', 'pt-BR']) {
    assert.equal(formatDuration(AT, AT, language, 'span'), '0 s')
    assert.equal(formatDuration(AT, AT + 59, language, 'span'), '59 s')
    assert.equal(formatDuration(AT, AT + 60, language, 'span'), '1 min 00 s')
    assert.equal(formatDuration(AT, AT + 247, language, 'span'), '4 min 07 s')
    assert.equal(formatDuration(AT, AT + 3900, language, 'span'), '1 h 05 min')
  }
})

test('missing values stay missing and a negative difference reads as zero', () => {
  for (const missing of [null, undefined, Number.NaN, '1800000000', Infinity, 8_640_000_000_001]) {
    assert.equal(formatShortTime(missing, AT, 'en'), '')
    assert.equal(formatFullTime(missing, 'en'), '')
    assert.equal(formatDuration(missing, AT, 'en'), '')
    assert.equal(formatDuration(AT, missing, 'en'), '')
  }
  assert.equal(formatShortTime(AT, null, 'en'), '1/15/27, 5:00 AM', 'without a now the date is shown')
  assert.equal(formatDuration(AT + 5, AT, 'en'), '00:00')
  assert.equal(formatDuration(AT + 5, AT, 'pt-BR', 'span'), '0 s')
})
