// Invented Swarms with Groups, for the tests of the Graph by task.
import { member } from './harness.mjs'

export const LEAD = 'coordinator'
export const T = 1_799_990_000

const ROUTE = { coder: 'code', rev: 'review', qa: 'qa', scout: 'research' }
const STATES = {
  working: { state: 'working' },
  waiting: { run_state: 'stopped', status: 'done', state: 'awaiting_verdict', rule: 'latest_post_done' },
  done: { run_state: 'stopped', status: 'done', state: 'done', rule: 'latest_post_done' },
  accepted: { run_state: 'stopped', status: 'done', state: 'accepted', rule: 'latest_post_done' },
  blocked: { run_state: 'stopped', status: 'needs_attention', state: 'must_act', rule: 'ended_with_unread' },
  retired: { run_state: 'killed', status: 'done', state: 'retired', rule: 'member_killed', killed_at: T + 5000 },
}

export function person(name, state, over = {}) {
  const word = name.split('-')[0]
  return member(name, { role: word === 'coder' ? 'worker' : word === 'scout' ? 'scout' : 'verifier', option_hint: ROUTE[word], subagent_id: `sa-${name}`, created_at: T, ...STATES[state], ...over })
}
export const lead = () => member(LEAD, { role: LEAD, state: 'lead', created_at: T })

/** Two Groups at work, one that is finished, and a Member in none. */
export function small() {
  return {
    members: [
      lead(),
      person('coder-1', 'working'), person('rev-1', 'working'), person('rev-2', 'retired'),
      person('coder-2', 'blocked'), person('rev-3', 'working'),
      person('coder-3', 'accepted'), person('rev-4', 'done'),
      person('scout-1', 'working'),
    ],
    member_groups: [
      { title: 'Read the new format', members: ['coder-1', 'rev-1', 'rev-2'] },
      { title: 'Undo a change', members: ['coder-2', 'rev-3'] },
      { title: 'The old reader', members: ['coder-3', 'rev-4'] },
    ],
    posts: [
      { author: LEAD, text: '@coder-1 @coder-2 @coder-3 start' },
      { author: 'coder-3', text: '@rev-4 please look' },
      { author: 'rev-4', text: '@coder-3 fine' },
      { author: 'rev-4', text: `@${LEAD} accepted` },
      { author: 'coder-3', text: '@coder-1 the reader is in' },
      { author: 'coder-1', text: '@rev-1 please look' },
      { author: 'rev-1', text: '@coder-1 one thing' },
      { author: 'rev-1', text: '@coder-1 and another' },
      { author: 'coder-2', text: '@coder-1 which format?' },
    ],
  }
}

/** `open` Groups at work and `finished` ones, each with a producer and `checkers`. Finished ones ended in their order. */
export function large(open, finished, checkers = 3) {
  const [members, member_groups, posts] = [[lead()], [], []]
  let seq = 0
  const say = (author, to) => { seq += 1; posts.push({ author, text: `@${to} look at this` }) }
  for (let g = 1; g <= open + finished; g += 1) {
    const state = g <= finished ? 'done' : 'working'
    const names = [`coder-${g}`, ...Array.from({ length: checkers }, (_, i) => `rev-${checkers * (g - 1) + i + 1}`)]
    for (const [i, name] of names.entries()) {
      say(LEAD, name)
      if (i) say(name, names[0])
      members.push(person(name, state, { last_post_seq: seq }))
    }
    if (g > 1) say(names[0], `coder-${g - 1}`)
    member_groups.push({ title: `Piece of work ${g}`, members: names })
  }
  return { members, member_groups, posts }
}
