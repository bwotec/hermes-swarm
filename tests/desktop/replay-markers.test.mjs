// Opening-only marker tests for Replay: shared 42-case table across openingMarker and replayStateAt.
import assert from 'node:assert/strict'
import { test } from 'node:test'

import './harness.mjs'

const { openingMarker, replayStateAt } = await import(new URL('../../desktop/plugin.js', import.meta.url))

const T = 1_800_000_000

const MARKER_CASES = [
  ['done_plain', '[done] parser shipped', '[done]'],
  ['done_bare', '[done]', '[done]'],
  ['done_upper', '[DONE] parser shipped', '[done]'],
  ['done_mixed_case', '[Done] parser shipped', '[done]'],
  ['done_leading_ws', '  \t[done] parser shipped', '[done]'],
  ['done_one_mention', '@coordinator [done] parser shipped', '[done]'],
  ['done_multi_mention_punct', '@coordinator, @rev-1: [done] parser shipped', '[done]'],
  ['done_mention_colon_nospace', '@coordinator:[done] parser shipped', null],
  ['done_mention_all', '@all [done] wave complete', '[done]'],
  ['done_wrap_bold', '**[done]** parser shipped', '[done]'],
  ['done_wrap_italic_star', '*[done]* parser shipped', '[done]'],
  ['done_wrap_backtick', '`[done]` parser shipped', '[done]'],
  ['done_wrap_underscore', '_[done]_ parser shipped', '[done]'],
  ['done_mention_and_wrap', '  @Coordinator, @rev-1: **[DONE]** parser shipped', '[done]'],
  ['done_system_close', '[done] Swarm closed: all checks green', '[done]'],
  ['checkpoint_plain', '[checkpoint] slice 1 ready', '[checkpoint]'],
  ['checkpoint_mention_wrap', '@coordinator: `[CHECKPOINT]` part 1/2', '[checkpoint]'],
  ['live_multiline_checkpoint_then_done', '[checkpoint] ouro parte 1/2\n[done] @coordinator ouro.psv ok', '[checkpoint]'],
  ['mid_sentence_done', "Waiting for collectors' [done] posts", null],
  ['mid_sentence_inline_code', "Waiting for collectors' `[done]` posts", null],
  ['mid_sentence_checkpoint', 'Posting a [checkpoint] soon', null],
  ['negated_done', 'Not [done] yet, comparison pending', null],
  ['trailing_done', 'Wave 1 merged. [done]', null],
  ['later_line_done', 'Progress update\n[done] @coordinator shipped', null],
  ['later_line_checkpoint', 'Progress update\n[checkpoint] part 1', null],
  ['blank_line_then_done', '\n[done] on line two', '[done]'],
  ['mention_newline_done', '@coordinator\n[done] on line two', '[done]'],
  ['inline_code_example_at_start', '`[done] @coordinator ouro.psv` is the example', null],
  ['fenced_code_done', '```\n[done] shipped\n```', null],
  ['quoted_double_done', '"[done]" is the completion marker', null],
  ['blockquote_done', '> [done] quoted previous post', null],
  ['mismatched_wrapper', '**[done]* mismatched', null],
  ['unclosed_wrapper', '**[done] unclosed', null],
  ['mention_without_sep', '@coordinator[done] missing space', null],
  ['email_prefix_done', 'user@example.com [done] not a mention', null],
  ['markdown_link_done', '[done](https://example.com) link', null],
  ['done_mention_semicolon', '@all; [done] shipped', '[done]'],
  ['done_mention_nbsp', '@coordinator\u00a0[done]', '[done]'],
  ['done_mention_newline_shipped', '@coordinator\n[done] shipped', '[done]'],
  ['checkpoint_multi_mention', '@a, @b: [checkpoint] part 1', '[checkpoint]'],
  ['unicode_long_s_mention', '@\u017fam [done]', null],
  ['unicode_kelvin_checkpoint', '[chec\u212apoint]', null],
]

function workerPostFixture(text, extra = {}) {
  return {
    roster: [
      { name: 'coordinator', role: 'coordinator', created_at: T, killed_at: null, run_state: 'running' },
      { name: 'worker', role: 'worker', created_at: T, killed_at: null, run_state: 'stopped' },
    ],
    runs: [{ member: 'worker', started_at: T + 10, ended_at: T + 20 }],
    posts: [
      {
        swarm_id: 'sw1',
        seq: 1,
        author: 'worker',
        kind: 'post',
        text,
        mentions: [],
        mention_all: false,
        refs: [],
        created_at: T + 20,
        ...extra,
      },
    ],
    swarm: { created_at: T },
  }
}

test('openingMarker matches the opening-only rule across all 42 shared cases and empty inputs', () => {
  assert.equal(MARKER_CASES.length, 42)
  const actual = Object.fromEntries(MARKER_CASES.map(([name, text]) => [name, openingMarker(text)]))
  const expected = Object.fromEntries(MARKER_CASES.map(([name, , marker]) => [name, marker]))
  assert.deepEqual(actual, expected)
  assert.equal(openingMarker(''), null)
  assert.equal(openingMarker(null), null)
  assert.equal(openingMarker(undefined), null)
})

test('replayStateAt marks worker done iff opening marker is [done] across all 42 shared cases', () => {
  assert.equal(MARKER_CASES.length, 42)
  const actual = Object.fromEntries(
    MARKER_CASES.map(([name, text]) => [name, replayStateAt(workerPostFixture(text), 1).members.worker]),
  )
  const expected = Object.fromEntries(
    MARKER_CASES.map(([name, , marker]) => [name, marker === '[done]' ? 'done' : 'resting']),
  )
  assert.deepEqual(actual, expected)
})

test('replayStateAt keeps a worker resting after a multiline checkpoint quoting [done] until its real [done]', () => {
  const frozen = {
    roster: [
      { name: 'coordinator', role: 'coordinator', created_at: T, killed_at: null, run_state: 'running' },
      { name: 'collector', role: 'worker', created_at: T, killed_at: null, run_state: 'stopped' },
    ],
    runs: [
      { member: 'collector', started_at: T + 10, ended_at: T + 25 },
      { member: 'collector', started_at: T + 40, ended_at: T + 60 },
    ],
    posts: [
      {
        swarm_id: 'sw1',
        seq: 1,
        author: 'collector',
        kind: 'post',
        text: '[checkpoint] ouro parte 1/2\n[done] @coordinator ouro.psv ok',
        mentions: ['coordinator'],
        mention_all: false,
        refs: [],
        created_at: T + 25,
      },
      {
        swarm_id: 'sw1',
        seq: 2,
        author: 'collector',
        kind: 'post',
        text: '@coordinator [done] ouro.psv ok',
        mentions: ['coordinator'],
        mention_all: false,
        refs: [],
        created_at: T + 60,
      },
    ],
    swarm: { created_at: T },
  }
  assert.equal(replayStateAt(frozen, 1).members.collector, 'resting')
  assert.equal(replayStateAt(frozen, 2).members.collector, 'done')
})
