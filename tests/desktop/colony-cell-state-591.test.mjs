// The button of a Colony cell says the state of its job at every size: waiting, else working, else done.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import { cleanup, member, textOf } from './harness.mjs'
import { openGraph, req } from './colony-port.mjs'

const cleanups = []
afterEach(async () => {
  await cleanup()
  for (const fn of cleanups.splice(0).reverse()) fn()
})

const WORDS = {
  en: { waiting: 'Waiting', working: 'Working', done: 'Done' },
  'pt-BR': { waiting: 'Aguardando', working: 'Trabalhando', done: 'Concluído' },
}
const task = (owner, status) => ({ title: `Task of ${owner}`, owner, status })
const members = [
  member('coordinator', { role: 'coordinator' }),
  member('mix-1', { option_hint: 'code', status: 'working' }),
  member('mix-2', { option_hint: 'code', status: 'review', waiting_on: ['mix-1'] }),
  member('busy-1', { option_hint: 'review', status: 'working' }),
  member('ready-1', { option_hint: 'qa', status: 'done', run_state: 'stopped' }),
  member('idle-1', { option_hint: 'design', status: 'idle', run_state: 'stopped' }),
  // Enough jobs for the smallest cells of the pane.
  ...Array.from({ length: 16 }, (_, i) => member(`more-${i}`, { option_hint: `route-${i}`, status: 'working' })),
]
const plan = { goal: 'States', threads: [{ title: 'All', tasks: [task('ready-1', 'done'), task('idle-1', 'todo')] }] }

for (const [language, words] of Object.entries(WORDS)) {
  test(`a cell button names the state of its job at 230, 330 and 1107 px (${language})`, async () => {
    const { pane, stage } = await openGraph({ members, plan }, cleanups, { language, width: 330 })
    const name = (id) => textOf(req(pane, `[data-colony-cell-btn="${id}"]`))
    for (const width of [330, 1107, 230]) {
      await stage.resize(width)
      assert.equal(name('job:Coder').endsWith(` · ${words.waiting}`), true, `${width} px, one waits and one works: ${name('job:Coder')}`)
      assert.equal(name('job:Reviewer').endsWith(` · ${words.working}`), true, `${width} px, working: ${name('job:Reviewer')}`)
      assert.equal(name('job:QA').endsWith(` · ${words.done}`), true, `${width} px, done: ${name('job:QA')}`)
      assert.match(name('job:Designer'), /\)$/, `${width} px, nothing to say: ${name('job:Designer')}`)
    }
  })
}
