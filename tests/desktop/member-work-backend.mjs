// The `work` route for the Desktop tests: the fake backend of harness.mjs plus `GET /swarms/<id>/work`, with and
// without `github=1`, in the shape of docs/operations.md.
import { button, click, fakeBackend, memberRow, openPane, setup, textOf } from './harness.mjs'

const HOST = 'https://github.com'
export const REPO_NAME = 'acme/app'
const ref = (kind, where, id, fields) => ({ kind, ...id, repo: REPO_NAME, url: `${HOST}/${REPO_NAME}/${where}`, state: null, title: null, ...fields })
export const issue = (number, fields) => ref('issue', `issues/${number}`, { number }, fields)
export const pull = (number, fields) => ref('pull_request', `pull/${number}`, { number }, fields)
export const commit = (sha, fields) => ref('commit', `commit/${sha}`, { sha }, { confirmed: false, ...fields })

/** `plain` and `github` are Member name -> references of a Swarm. `github` null: it answers with the plain ones and
 *  `why`. `backend.work` can be changed at any time; `hold` keeps every answer of GitHub back until `release()`.
 *  `backend.work.heldPlain`, set to an array, does the same for the answers without GitHub. */
export function workBackend({ plain = {}, github = null, why = 'no_gh', enabled = true, isKnown = true, isHeld = false, fails = null, ...options } = {}) {
  const backend = fakeBackend(options)
  const { handle } = backend
  backend.work = { plain, github, why, enabled, isKnown, held: isHeld ? [] : null, heldPlain: null, fails }
  backend.hold = () => (backend.work.held = [])
  backend.release = () => {
    const held = backend.work.held ?? []
    backend.work.held = null
    for (const go of held) go()
  }
  backend.handle = async (requestPath, opts) => {
    const [, id, asks] = /^\/swarms\/([^/?]+)\/work(\?github=1)?$/.exec(requestPath) ?? []
    const { work } = backend
    if (!id || !work.isKnown) return handle(requestPath, opts)
    // The answer is that of the moment of the request, also when it is held back.
    const { fails, github, enabled } = work
    const isAnswered = Boolean(asks && github)
    const members = enabled ? (isAnswered ? github : work.plain) : {}
    const answer = { id, rev: backend.swarm(id).rev, enabled, github: asks && enabled ? (isAnswered ? 'ok' : work.why) : 'not_asked', members }
    const held = asks ? work.held : work.heldPlain
    if (held) await new Promise((go) => held.push(go))
    if (fails) throw fails
    return answer
  }
  return backend
}

/** The Members tab of the Swarm `Ship` over `workBackend`. */
export async function openWork({ swarm = {}, now, more = [], ...options }) {
  const backend = workBackend({ ...options, swarms: [{ id: 'sw1', title: 'Ship', ...swarm }, ...more] })
  const env = await setup({ now, backend, ...options })
  const opened = []
  env.ctx.os.openExternal = async (url) => opened.push(url) > 0
  const pane = await openPane(env)
  await click(button(pane, /Ship/))
  await env.tick()
  env.fake.tipLabels = []
  await click(button(pane, options.language === 'pt-BR' ? 'Membros' : 'Members'))
  return { env, pane, backend, opened }
}

export const lineOf = (pane, name) => memberRow(pane, name)?.querySelector('[data-member-work]') ?? null
export const linksOf = (pane, name) => [...(lineOf(pane, name)?.querySelectorAll('[data-work-ref]') ?? [])]
/** The visible texts of the links of `name`, in order. */
export const shownOf = (pane, name) => linksOf(pane, name).map(textOf)
/** The requests of the work route since the last `env.clearCalls()`. */
export const workCalls = (env) => env.paths().filter((path) => /\/work(\?|$)/.test(path))
