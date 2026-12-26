// Every route of the job table has a job of its own in the pane: the word on each surface, the
// Colony cell and its place, and an old roster regrouped when it is read. The words come from the
// fixture the engine test reads too. Never pass a DOM node, document, or window to assert.*.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { afterEach, test } from 'node:test'

import { PLUGIN_PATH, REPO, absent, button, cleanup, click, member, memberRow, openMembers, openPane, setup, textOf, type } from './harness.mjs'
import { antsIn, openGraph, req } from './colony-port.mjs'

const plugin = await import(new URL(`file://${PLUGIN_PATH}`).href)
const fixture = JSON.parse(readFileSync(path.join(REPO, 'tests', 'fixtures', 'member-jobs.json'), 'utf8'))

const cleanups = []
afterEach(async () => {
  await cleanup()
  for (const fn of cleanups.splice(0).reverse()) fn()
})

// The Colony's order: related jobs side by side, one line per family.
const FAMILIES = [
  ['code', 'frontend'],
  ['review', 'adversary', 'judge', 'security', 'qa'],
  ['design', 'plan', 'orchestrate', 'simplify', 'advisor', 'observer'],
  ['debug', 'reverse', 'ops'],
  ['research', 'audit', 'inventory', 'data'],
  ['writing', 'translate', 'summarize', 'extract', 'classify', 'convert'],
  ['media', 'browser', 'chore', 'swarm', 'general'],
]
const ROUTES = FAMILIES.flat()
const ROLE_WORDS = { coordinator: 'Coordinator', worker: 'Worker', verifier: 'Verifier', scout: 'Scout' }
const JOBS = new Map(fixture.cases.filter((row) => row.role === 'worker' && ROUTES.includes(row.route)).map((row) => [row.route, row.expected_label]))
const cellId = (route) => `job:${JOBS.get(route)}`

const lead = () => member('coordinator', { role: 'coordinator', status: 'idle' })
const onRoute = (name, route, at, overrides = {}) => member(name, { option_hint: route, created_at: at, ...overrides })
const cellButtons = (pane) => [...pane.querySelectorAll('[data-colony-cell-btn]')].map((el) => el.getAttribute('data-colony-cell-btn'))
const cellTitle = (pane, id) => [...req(pane, `[data-colony-label="${id}"]`).querySelectorAll('[data-colony-title]')].map(textOf).join(' ')

test('the 31 routes have 31 jobs, none is a role word, and every role but the Lead takes them', () => {
  assert.equal(new Set(ROUTES).size, 31)
  assert.equal(JOBS.size, 31)
  assert.equal(new Set(JOBS.values()).size, 31)
  for (const route of ROUTES) {
    const job = JOBS.get(route)
    assert.equal(plugin.jobOfRoute(route), job, route)
    assert.equal(Object.values(ROLE_WORDS).includes(job), false, `${job} is not a role word`)
    for (const [role, roleWord] of Object.entries(ROLE_WORDS)) {
      assert.equal(plugin.memberJobLabel({ role, option_hint: route }), role === 'coordinator' ? roleWord : job, `${role}/${route}`)
    }
  }
})

test('the route table of the pane holds exactly the routes of the fixture', () => {
  const table = readFileSync(PLUGIN_PATH, 'utf8').split('const JOB_BY_ROUTE = new Map([\n')[1].split('\n])')[0]
  const rows = [...table.matchAll(/^ {2}\['([^']+)', '([^']+)'\],$/gm)].map((row) => row.slice(1))
  assert.equal(rows.length, table.split('\n').length, 'every line of the table is one route')
  // An unknown route keeps its own name, so a worker row with another word is a row of the table.
  const known = fixture.cases.filter((row) => row.role === 'worker' && row.route !== null && row.expected_label !== row.route)
  assert.deepEqual(Object.fromEntries(rows), Object.fromEntries(known.map((row) => [row.route.trim(), row.expected_label])))
  assert.deepEqual(rows.map(([route]) => route), ROUTES)
})

for (const count of [1, 7, 18, 19, 31]) {
  test(`${count} jobs: a cell each up to 18, related jobs side by side, the rest in the last cell`, async () => {
    const routes = ROUTES.slice(0, count)
    // The roster is in the opposite order, so only the job table can explain the cells.
    const members = [lead(), ...routes.map((route, i) => onRoute(`m-${route}`, route, 1_800_000_000 + i)).reverse()]
    const { pane } = await openGraph({ members }, cleanups, { width: 876 })
    const own = routes.slice(0, 18)
    const rest = routes.slice(18)
    assert.deepEqual(cellButtons(pane), ['hub', ...own.map(cellId), ...(rest.length ? ['other'] : [])])
    for (const route of own) assert.deepEqual(antsIn(pane, cellId(route)), [`m-${route}`], route)
    if (rest.length === 0) return
    await click(req(pane, '[data-colony-cell-btn="other"]'))
    const rows = [...pane.querySelectorAll('[data-colony-card-row]')].map((el) => el.getAttribute('data-colony-card-row'))
    assert.deepEqual(rows.sort(), rest.map((route) => `m-${route}`).sort())
  })
}

test('an unknown route keeps its own name in the Members list and in its own Colony cell', async () => {
  const members = [lead(), onRoute('g-1', 'gardening', 3), onRoute('last-1', 'general', 2), member('w-1', { created_at: 1 })]
  const { env, pane } = await openMembers({ swarm: { members } })
  cleanups.push(() => env.unload())
  assert.equal(textOf(req(memberRow(pane, 'g-1'), '[data-member-job]')), 'gardening')
  await cleanup()
  const graph = await openGraph({ members }, cleanups, { width: 876 })
  assert.deepEqual(cellButtons(graph.pane), ['hub', cellId('general'), 'job:gardening', 'job:Worker'])
  assert.equal(cellTitle(graph.pane, 'job:gardening'), 'gardening')
})

for (const language of ['en', 'pt-BR']) {
  test(`an old roster regroups when read: a stored coder-19 on frontend is Frontend (${language})`, async () => {
    const swarm = {
      members: [
        lead(),
        onRoute('coder-18', 'code', 1),
        onRoute('coder-19', 'frontend', 2),
        onRoute('reviewer-1', 'review', 3, { role: 'verifier' }),
        onRoute('reviewer-2', 'adversary', 4, { role: 'verifier' }),
        onRoute('checker-1', 'frontend', 5, { role: 'verifier' }),
      ],
    }
    const { env, pane } = await openMembers({ language, swarm })
    cleanups.push(() => env.unload())
    const heads = ['coder-18', 'coder-19', 'reviewer-1', 'reviewer-2', 'checker-1'].map((name) => {
      const row = memberRow(pane, name)
      return `${textOf(req(row, '[data-member-job]'))} ${textOf(req(row, '[data-member-handle]'))}`
    })
    assert.deepEqual(heads, [
      'Coder @coder-18',
      'Frontend 1 @coder-19',
      'Reviewer @reviewer-1',
      'Adversary @reviewer-2',
      'Frontend 2 @checker-1',
    ])
    await cleanup()
    const graph = await openGraph(swarm, cleanups, { language, width: 876 })
    assert.deepEqual(cellButtons(graph.pane), ['hub', 'job:Coder', 'job:Frontend', 'job:Reviewer', 'job:Adversary'])
    assert.deepEqual(antsIn(graph.pane, 'job:Frontend'), ['checker-1', 'coder-19'])
  })
}

for (const language of ['en', 'pt-BR']) {
  test(`an advisor and an observer have their job word in every tab (${language})`, async () => {
    const want = { 'advisor-1': 'Advisor', 'observer-1': 'Observer' }
    const names = Object.keys(want)
    const swarm = {
      id: 'sw1',
      title: 'Ship',
      members: [lead(), onRoute('advisor-1', 'advisor', 1), onRoute('observer-1', 'observer', 2)],
      posts: [{ author: 'advisor-1', text: '@observer-1 look here' }, { author: 'observer-1', text: '@advisor-1 seen' }],
    }
    const env = await setup({ language, swarms: [swarm] })
    cleanups.push(() => env.unload())
    const pane = await openPane(env)
    await click(button(pane, /Ship/))
    await env.tick()
    const openTab = async (tab) => {
      await click(req(pane, `[data-tab="${tab}"]`))
      await env.tick()
    }
    const words = (read) => Object.fromEntries(names.map((name) => [name, textOf(req(pane, read(name)))]))
    assert.deepEqual(words((name) => `[data-team-tile="${name}"] [data-team-job]`), want, 'Overview')
    await openTab('members')
    assert.deepEqual(words((name) => `[data-member-row="${name}"] [data-member-job]`), want, 'Members')
    await openTab('board')
    const authors = ['Advisor @advisor-1', 'Observer @observer-1']
    assert.deepEqual([1, 2].map((seq) => textOf(req(pane, `[data-seq="${seq}"] [data-post-author]`))), authors, 'Board')
    // The export holds the stored route and name, and no job word.
    await openTab('history')
    await click(req(pane, '[data-raw-segment="json"]'))
    const raw = JSON.parse(req(pane, '[data-raw-section="members"] [data-raw-json]').textContent)
    assert.deepEqual(raw.members.slice(1).map((m) => [m.name, m.option_hint]), [['advisor-1', 'advisor'], ['observer-1', 'observer']], 'Raw')
    await cleanup()

    const graph = (await openGraph(swarm, cleanups, { language, width: 876 })).pane
    const colony = () => names.map((name) => [cellTitle(graph, `job:${want[name]}`), textOf(req(graph, `[data-colony-handle="${name}"]`))])
    const twice = Object.values(want).map((job) => [job, job])
    assert.deepEqual(cellButtons(graph), ['hub', 'job:Advisor', 'job:Observer'])
    assert.deepEqual(colony(), twice, 'Graph')
    await click(req(graph, '[data-replay-control="start"]'))
    await type(req(graph, '[data-replay-slider]'), '2')
    assert.deepEqual(colony(), twice, 'Replay')
    assert.equal(textOf(req(graph, '[data-replay-caption] [data-post-author]')), authors[1], 'Replay caption')
    await click(req(graph, '[data-graph-view="mentions"]'))
    assert.deepEqual(names.map((name) => textOf(req(graph, `[data-mentions-node="${name}"]`))), Object.values(want), 'Mentions')
  })
}

const longest = [...JOBS.values()].reduce((a, b) => (b.length > a.length ? b : a))
const longestRoute = [...JOBS].find(([, job]) => job === longest)[0]

for (const language of ['en', 'pt-BR']) {
  for (const [count, radius, px] of [[6, 64.9, 10.3], [7, 49.12, 9]]) {
    test(`at 380 px with ${count} jobs the longest word is whole on its cell and on its card (${language})`, async () => {
      const routes = [longestRoute, ...ROUTES.filter((route) => route !== longestRoute)].slice(0, count)
      const members = [lead(), ...routes.map((route, i) => onRoute(`m-${route}`, route, i))]
      // The map of a 380 px pane is 350 px wide: the pane's padding takes the rest.
      const { pane } = await openGraph({ members }, cleanups, { language, width: 350 })
      const map = req(pane, '[data-colony-map]')
      assert.equal(Number(map.getAttribute('data-colony-radius')), radius)
      assert.deepEqual(routes.map((route) => cellTitle(pane, cellId(route))), routes.map((route) => JOBS.get(route)))
      assert.equal(Number(parseFloat(req(pane, `[data-colony-label="${cellId(longestRoute)}"] [data-colony-title]`).style.fontSize).toFixed(1)), px)
      await click(req(pane, `[data-colony-cell-btn="${cellId(longestRoute)}"]`))
      assert.equal(textOf(req(pane, `[data-colony-card-row="m-${longestRoute}"] [data-colony-card-job]`)), longest)
      assert.equal(absent(pane, '[data-colony-cell="other"]'), true)
    })
  }
}
