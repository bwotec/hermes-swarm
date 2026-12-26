// Invented Swarms with Lanes: a sub-coordinator that leads producers, each of which leads its own checkers.
import { LEAD, lead, person } from './graph-tasks.mjs'

const words = (said) => (Array.isArray(said) ? said : [said])
/** A sub-coordinator, as the engine enlists it: a scout in the store, with the job Orchestrator. */
export const boss = (name, state = 'working', over = {}) => person(name, state, { role: 'scout', option_hint: 'orchestrate', option: 'orchestrate', ...over })

/**
 * A Swarm of `lanes`, `{ name, state, pieces }`, of `lone` pieces and of `direct` Members. A piece is `[title, { name: state }]`
 * with its producer first, and a state can come with more fields, `[state, fields]`. The engine puts the sub-coordinator last
 * in its call. One that `isFreed` was retired: then the answer has no manager for its producers any more.
 */
export function laneSwarm({ lanes = [], lone = [], direct = {}, posts = [{ author: LEAD, text: '@coder-1 start' }] }) {
  const [members, member_groups] = [[lead()], []]
  const addPiece = ([title, crew], manager) => {
    const names = Object.keys(crew)
    for (const name of names) {
      const by = name === names[0] ? manager : names[0]
      members.push(person(name, ...words(crew[name])))
      if (by) members.at(-1).manager = by
    }
    member_groups.push({ title, members: names })
  }
  for (const { name, state = 'working', over = {}, pieces, isFreed = false } of lanes) {
    for (const piece of pieces) addPiece(piece, isFreed ? null : name)
    members.push(boss(name, state, over))
  }
  for (const piece of lone) addPiece(piece, null)
  for (const [name, state] of Object.entries(direct)) members.push(person(name, ...words(state)))
  return { members, member_groups, posts }
}

const planned = { run_state: 'planned', status: 'queued', state: null, rule: '' }
const forLead = { next_actor: LEAD, reason: 'ended_with_unread' }
const LOGIN = ['Login', { 'coder-1': 'working', 'rev-1': 'working' }]
const SEARCH = ['Search', { 'coder-2': 'accepted', 'rev-2': 'done' }]
const EXPORT = ['Export of orders', { 'coder-3': 'working', 'rev-3': 'waiting' }]
const IMPORT = ['Client import', { 'coder-4': 'waiting', 'rev-4': 'working' }]

/** One Swarm for each story of a Lane. */
export const STORIES = {
  atWork: () => laneSwarm({ lanes: [{ name: 'orchestrator-1', pieces: [LOGIN, SEARCH] }] }),
  notStarted: () => laneSwarm({
    lanes: [{ name: 'orchestrator-1', over: planned, pieces: [['Login', { 'coder-1': ['working', planned], 'rev-1': ['working', planned] }], ['Search', { 'coder-2': ['working', planned], 'rev-2': ['working', planned] }]] }],
  }),
  stopped: () => laneSwarm({
    lanes: [{ name: 'orchestrator-1', state: 'blocked', over: forLead, pieces: [['Login', { 'coder-1': 'waiting', 'rev-1': 'done' }], SEARCH] }],
  }),
  retired: () => laneSwarm({ lanes: [{ name: 'orchestrator-1', state: 'retired', isFreed: true, pieces: [LOGIN, SEARCH] }] }),
  blocked: () => laneSwarm({
    lanes: [{ name: 'orchestrator-1', pieces: [LOGIN, ['Search', { 'coder-2': ['blocked', forLead], 'rev-2': 'waiting' }]] }],
  }),
  beside: () => laneSwarm({ lanes: [{ name: 'orchestrator-1', pieces: [LOGIN, SEARCH] }], lone: [['Release notes', { 'coder-5': 'working', 'rev-5': 'working' }]], direct: { 'scout-1': 'working' } }),
  two: () => laneSwarm({ lanes: [{ name: 'orchestrator-1', pieces: [LOGIN, SEARCH] }, { name: 'orchestrator-2', pieces: [EXPORT, IMPORT] }] }),
  finished: () => laneSwarm({ lanes: [{ name: 'orchestrator-1', state: 'done', pieces: [['Login', { 'coder-1': 'accepted', 'rev-1': 'done' }], SEARCH] }, { name: 'orchestrator-2', pieces: [EXPORT, IMPORT] }] }),
  large: () => laneSwarm({
    lanes: [{
      name: 'orchestrator-1',
      pieces: ['Login', 'Search', 'Export of orders', 'Client import', 'Reminder by mail for each late payment'].map((title, g) => [title, Object.fromEntries([[`coder-${g + 1}`, g ? 'working' : 'waiting'], ...Array.from({ length: 10 }, (_, i) => [`rev-${10 * g + i + 1}`, i < 4 ? 'working' : i < 8 ? 'done' : 'retired'])])]),
    }],
  }),
}
/** A producer that leads its checkers, without a sub-coordinator: no Lane. */
export const noLane = () => laneSwarm({ lone: [LOGIN, SEARCH], direct: { 'scout-1': 'working' } })
