// Pure cleanPreview(text) helper and Colony selected-thread card one-line previews.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'
import { pathToFileURL } from 'node:url'

import { PLUGIN_PATH, button, cleanup, click, member, openPane, setup, textOf } from './harness.mjs'

const cleanups = []
afterEach(async () => {
  await cleanup()
  for (const fn of cleanups.splice(0).reverse()) fn()
})

const plugin = await import(pathToFileURL(PLUGIN_PATH).href)

function clean(input) {
  assert.equal(typeof plugin.cleanPreview, 'function', 'desktop/plugin.js must export cleanPreview(text)')
  return plugin.cleanPreview(input)
}

async function openColonyCard(swarmSpec, cellId = 'job:Worker') {
  const env = await setup({ swarms: [{ id: 'sw1', title: 'Ship', ...swarmSpec }] })
  const pane = await openPane(env)
  await click(button(pane, /Ship/))
  await env.tick()
  await click(button(pane, 'Graph'))
  const cellBtn = pane.querySelector(`[data-colony-cell-btn="${cellId}"]`)
  assert.equal(cellBtn !== null, true, `colony cell button for ${cellId}`)
  await click(cellBtn)
  const card = pane.querySelector(`[data-colony-card="${cellId}"]`)
  assert.equal(card !== null, true, `colony card for ${cellId}`)
  return { env, pane, card }
}

function colonyRowPreview(card, name, taskTitle) {
  const row = card.querySelector(`[data-colony-card-row="${name}"]`)
  assert.equal(row !== null, true, `colony card row for @${name}`)
  const previewEl = [...row.querySelectorAll('span[title]')].find((el) => el.getAttribute('title') !== taskTitle) ?? null
  assert.equal(previewEl !== null, true, `preview span for @${name}`)
  return previewEl
}

// -- 1. Unit tests for cleanPreview(text) ---------------------------------------------------------

test('cleanPreview removes leading @name and @all addresses while keeping mid-sentence handles and emails', () => {
  assert.equal(clean('@coordinator Fixed retry loop'), 'Fixed retry loop')
  assert.equal(clean('@coordinator @verifier Ready to review'), 'Ready to review')
  assert.equal(clean('@all Build is green'), 'Build is green')
  assert.equal(clean('@impl-1, @verifier: Please check'), 'Please check')
  assert.equal(clean('@coordinator — Done with parser'), 'Done with parser')
  assert.equal(clean('Ready for review @verifier soon'), 'Ready for review @verifier soon')
  assert.equal(clean('Contact user@example.com for access'), 'Contact user@example.com for access')
})

test('cleanPreview removes leading [done] and [checkpoint] markers but keeps [stall] and unknown bracketed markers', () => {
  assert.equal(clean('[done] Tests pass'), 'Tests pass')
  assert.equal(clean('[DONE] Tests pass'), 'Tests pass')
  assert.equal(clean('[checkpoint] Halfway through migration'), 'Halfway through migration')
  assert.equal(clean('@coordinator @verifier [done] Parser updated'), 'Parser updated')
  assert.equal(clean('[done] @coordinator Shipped fix'), 'Shipped fix')
  assert.equal(clean('[stall] Waiting on lock'), '[stall] Waiting on lock')
  assert.equal(clean('@coordinator [stall] Worker idle'), '[stall] Worker idle')
  assert.equal(clean('[blocked] Needs API key'), '[blocked] Needs API key')
  assert.equal(clean('@all [warn] Disk space low'), '[warn] Disk space low')
  assert.equal(clean('[wip] Still drafting'), '[wip] Still drafting')
})

test('cleanPreview strips leading Markdown headings and bullets while keeping opening and mid-text ** bold, numbers, code-quoted markers, and math intact', () => {
  assert.equal(clean('## Summary of findings'), 'Summary of findings')
  assert.equal(clean('@coordinator [done] ### Root cause found'), 'Root cause found')
  assert.equal(clean('- Fixed timeout race'), 'Fixed timeout race')
  assert.equal(clean('* Updated schema'), 'Updated schema')
  assert.equal(clean('1. First passing build'), '1. First passing build')
  assert.equal(clean('**404.** Retrying with a fresh cache #12'), '**404.** Retrying with a fresh cache #12')
  assert.equal(clean('404. Retrying with a fresh cache #12'), '404. Retrying with a fresh cache #12')
  assert.equal(clean('**Important** fix landed'), '**Important** fix landed')
  assert.equal(clean('@coordinator [done] **All tests green** on Linux'), '**All tests green** on Linux')
  assert.equal(clean('**Fixed *important* bug**'), '**Fixed *important* bug**')
  assert.equal(clean('**2 * 3** equals 6'), '**2 * 3** equals 6')
  assert.equal(clean('Kept **bold** mid-sentence'), 'Kept **bold** mid-sentence')
  assert.equal(clean('**Cut bold prefix'), '**Cut bold prefix')
  assert.equal(clean('Uses 2 ** 8 buckets'), 'Uses 2 ** 8 buckets')
  assert.equal(clean('Globs like a/**/b/** stay intact'), 'Globs like a/**/b/** stay intact')
  assert.equal(clean('`[done]` stays literal'), '[done] stays literal')
  assert.equal(clean('`@coordinator` stays literal'), '@coordinator stays literal')
})

test('cleanPreview unwraps inline code ticks and keeps all paths, URLs, routes, commands, dates, ratios, prose slash-lists, and scoped packages literal', () => {
  assert.equal(clean('Fixed `parseToken()` crash'), 'Fixed parseToken() crash')
  assert.equal(clean('@coordinator @verifier [done] `src/a/b/c.ts` …'), 'src/a/b/c.ts …')
  assert.equal(clean('@coordinator [done] Updated `src/a/b/c.ts` handler'), 'Updated src/a/b/c.ts handler')
  assert.equal(clean('Check ``foo`bar`` output'), 'Check foo`bar output')
  assert.equal(clean('Updated src/a/b/c.ts with retry'), 'Updated src/a/b/c.ts with retry')
  assert.equal(clean('Updated `src/a/b/c.ts` with retry'), 'Updated src/a/b/c.ts with retry')
  assert.equal(clean('Fixed /root/a/b/c.py:42 crash'), 'Fixed /root/a/b/c.py:42 crash')
  assert.equal(clean('Edited /srv/projects/hermes-swarm/desktop/plugin.js.'), 'Edited /srv/projects/hermes-swarm/desktop/plugin.js.')
  assert.equal(clean('Ran /usr/local/bin/node cleanly'), 'Ran /usr/local/bin/node cleanly')
  assert.equal(clean('See ./scripts/check.sh for details'), 'See ./scripts/check.sh for details')
  assert.equal(clean('Read ~/work/notes/spec.md first'), 'Read ~/work/notes/spec.md first')
  assert.equal(clean('See https://example.com/a/b/c.html for docs'), 'See https://example.com/a/b/c.html for docs')
  assert.equal(clean('Run /review before merge'), 'Run /review before merge')
  assert.equal(clean('Logged on 2026/12/13 with 2/3 passing'), 'Logged on 2026/12/13 with 2/3 passing')
  assert.equal(clean('Check pass/fail status'), 'Check pass/fail status')
  assert.equal(clean('Uses @hermes/plugin-sdk cleanly'), 'Uses @hermes/plugin-sdk cleanly')
  assert.equal(clean('Uses @hermes/plugin-sdk/dist/index.js cleanly'), 'Uses @hermes/plugin-sdk/dist/index.js cleanly')
  assert.equal(clean('Uses @scope/my-pkg/index.js cleanly'), 'Uses @scope/my-pkg/index.js cleanly')
  assert.equal(clean('Updated Overview/Members/Colony previews'), 'Updated Overview/Members/Colony previews')
  assert.equal(clean('Board/Replay/Raw stay unchanged'), 'Board/Replay/Raw stay unchanged')
  assert.equal(clean('Fixed interleaved markers/#seq/handles cleanly'), 'Fixed interleaved markers/#seq/handles cleanly')
  assert.equal(clean('Verified P0/P1/below-bar triage'), 'Verified P0/P1/below-bar triage')
})

test('cleanPreview keeps #seq references and handles interleaved markers, #seq references, and handles without dropping #seq', () => {
  assert.equal(clean('Fixed regression from #12'), 'Fixed regression from #12')
  assert.equal(clean('#4: Fixed parser'), '#4: Fixed parser')
  assert.equal(clean('[done] #4 @coordinator @p…'), '#4')
  assert.equal(clean('[done] #4 @coordinator @verifier Found bug'), '#4 Found bug')
  assert.equal(clean('@coordinator [done] #12 @verifier Fixed /root/a/b/c.py'), '#12 Fixed /root/a/b/c.py')
})

test('cleanPreview falls back to raw text when cleaning leaves nothing and returns empty string for blank inputs', () => {
  assert.equal(clean('@coordinator'), '@coordinator')
  assert.equal(clean('@coordinator @all [done]'), '@coordinator @all [done]')
  assert.equal(clean('  [checkpoint]  '), '[checkpoint]')
  assert.equal(clean(''), '')
  assert.equal(clean('   \n\t  '), '')
  assert.equal(clean(null), '')
  assert.equal(clean(undefined), '')
})

test('cleanPreview preserves non-ASCII, pt-BR text, astral emoji, and collapses multiline whitespace', () => {
  assert.equal(
    clean('@coordinator [done] Revisão concluída em src/core/revisao.py: sem regressões na validação 🚀'),
    'Revisão concluída em src/core/revisao.py: sem regressões na validação 🚀',
  )
  assert.equal(
    clean('@coordinator [done] Revisão concluída em `src/core/revisao.py`: sem regressões na validação 🚀'),
    'Revisão concluída em src/core/revisao.py: sem regressões na validação 🚀',
  )
  assert.equal(
    clean('@coordinator [checkpoint] Atenção: pontuação e acentuação (ção, é, ã, ü) preservadas 🎉'),
    'Atenção: pontuação e acentuação (ção, é, ã, ü) preservadas 🎉',
  )
  assert.equal(clean('@coordinator [done]\nFirst line\n  second line'), 'First line second line')
})

// -- 2. Colony selected-thread card preview tests -------------------------------------------------

test('Colony card preview line shows cleaned text, keeps raw text in hover title, and leaves waiting_on untouched', async () => {
  const rawPreview = '@coordinator [done] **Updated** `src/a/b/c.ts` retry loop (#12)'
  const { pane, card } = await openColonyCard({
    plan: {
      goal: 'Ship checkout',
      threads: [
        {
          title: 'Checkout',
          tasks: [
            { title: 'Fix retry', owner: 'impl-1' },
            { title: 'Audit retry', owner: 'verifier' },
          ],
        },
      ],
    },
    members: [
      member('coordinator', { role: 'coordinator', status: 'working' }),
      member('impl-1', { status: 'working', last_post_seq: 1, last_post_preview: rawPreview }),
      member('verifier', {
        role: 'verifier',
        status: 'needs_attention',
        run_state: 'stopped',
        waiting_on: ['impl-1'],
        last_post_seq: 2,
        last_post_preview: '@coordinator [done] Ignored while waiting',
      }),
    ],
    posts: [
      { author: 'impl-1', text: rawPreview },
      { author: 'verifier', text: '@coordinator [done] Ignored while waiting' },
    ],
  })

  const implPreview = colonyRowPreview(card, 'impl-1', 'Fix retry')
  assert.equal(textOf(implPreview), '**Updated** src/a/b/c.ts retry loop (#12)')
  assert.equal(implPreview.getAttribute('title'), rawPreview)

  // The verifier's job is Verifier, so its row sits in the Verifier cell's card.
  await click(pane.querySelector('[data-colony-cell-btn="job:Verifier"]'))
  const verifierCard = pane.querySelector('[data-colony-card="job:Verifier"]')
  assert.equal(verifierCard !== null, true, 'colony card for job:Verifier')
  const verifierPreview = colonyRowPreview(verifierCard, 'verifier', 'Audit retry')
  assert.equal(textOf(verifierPreview), 'Waiting @impl-1')
})

test('Colony card renders interleaved markers, #seq references, handles, and a long local path cleanly without dropping #seq', async () => {
  const truncatedHandles = '[done] #4 @coordinator @p…'
  const withLongPath = '[done] #4 @coordinator @verifier /root/projects/hermes/src/core/parser.py Fixed null token crash'
  const { card } = await openColonyCard({
    plan: {
      goal: 'Ship parser',
      threads: [
        {
          title: 'Parser',
          tasks: [
            { title: 'Triage #4', owner: 'impl-1' },
            { title: 'Patch parser', owner: 'impl-2' },
          ],
        },
      ],
    },
    members: [
      member('coordinator', { role: 'coordinator', status: 'working' }),
      member('impl-1', { status: 'working', last_post_seq: 1, last_post_preview: truncatedHandles }),
      member('impl-2', { status: 'working', last_post_seq: 2, last_post_preview: withLongPath }),
    ],
    posts: [
      { author: 'impl-1', text: truncatedHandles },
      { author: 'impl-2', text: withLongPath },
    ],
  })

  const p1 = colonyRowPreview(card, 'impl-1', 'Triage #4')
  assert.equal(textOf(p1), '#4')
  assert.equal(p1.getAttribute('title'), truncatedHandles)

  const p2 = colonyRowPreview(card, 'impl-2', 'Patch parser')
  assert.equal(textOf(p2), '#4 /root/projects/hermes/src/core/parser.py Fixed null token crash')
  assert.equal(p2.getAttribute('title'), withLongPath)
})

test('Colony card cleans a loaded full post before clipping, adds ellipsis to an unloaded 120-char cut prefix, and does not mark an exact 120-char loaded post as cut', async () => {
  // Case A: loaded full post (> 120 raw chars) is cleaned before clipping so text past raw char 120 appears.
  const fullPost = `@coordinator @verifier [done] \`src/deep/folder/handler.ts\` Fixed retry loop ${'a'.repeat(46)} VISIBLE_TAIL`
  const rawPrefix = Array.from(fullPost).slice(0, 120).join('')
  assert.equal(Array.from(rawPrefix).length, 120)
  assert.equal(rawPrefix.includes('VISIBLE_TAIL'), false)

  // Case B: unloaded 120-char cut prefix (#1 outside initial 200-post window) shows visible ellipsis.
  const rawCut = `@coordinator [done] /root/projects/app/src/core/engine.py Fixed queue drain ${'b'.repeat(44)}`
  assert.equal(Array.from(rawCut).length, 120)

  // Case C: exact 120-char loaded post (#201 inside window) is NOT marked as cut.
  const exact120 = `Exact finding ${'c'.repeat(106)}`
  assert.equal(Array.from(exact120).length, 120)

  const posts = Array.from({ length: 201 }, (_, i) => {
    if (i === 0) return { author: 'w-unloaded', text: `${rawCut} UNLOADED_EXTRA` }
    if (i === 199) return { author: 'w-loaded', text: fullPost }
    if (i === 200) return { author: 'w-exact', text: exact120 }
    return { author: 'coordinator', text: `post ${i + 1}` }
  })

  const { card } = await openColonyCard({
    plan: {
      goal: 'Ship clipping semantics',
      threads: [
        {
          title: 'Core',
          tasks: [
            { title: 'Loaded long post', owner: 'w-loaded' },
            { title: 'Unloaded cut post', owner: 'w-unloaded' },
            { title: 'Exact 120 post', owner: 'w-exact' },
          ],
        },
      ],
    },
    members: [
      member('coordinator', { role: 'coordinator', status: 'working' }),
      member('w-loaded', { status: 'working', last_post_seq: 200, last_post_preview: rawPrefix }),
      member('w-unloaded', { status: 'working', last_post_seq: 1, last_post_preview: rawCut }),
      member('w-exact', { status: 'working', last_post_seq: 201, last_post_preview: exact120 }),
    ],
    posts,
  })

  const loadedEl = colonyRowPreview(card, 'w-loaded', 'Loaded long post')
  assert.equal(textOf(loadedEl), `src/deep/folder/handler.ts Fixed retry loop ${'a'.repeat(46)} VISIBLE_TAIL`)
  assert.equal(textOf(loadedEl).endsWith('…'), false)
  assert.equal(loadedEl.getAttribute('title'), fullPost)

  const unloadedEl = colonyRowPreview(card, 'w-unloaded', 'Unloaded cut post')
  assert.equal(textOf(unloadedEl), `/root/projects/app/src/core/engine.py Fixed queue drain ${'b'.repeat(44)}…`)
  assert.equal(unloadedEl.getAttribute('title'), rawCut)

  const exactEl = colonyRowPreview(card, 'w-exact', 'Exact 120 post')
  assert.equal(textOf(exactEl), exact120)
  assert.equal(textOf(exactEl).endsWith('…'), false)
  assert.equal(exactEl.getAttribute('title'), exact120)
})

// -- 3. Narrow 3-rule path, route, glob, inline-code, wrapper, hover, and Replay parity tests -----

test('cleanPreview keeps Windows drive and UNC local paths (bare and backticked) whole while preserving :line and trailing punctuation', () => {
  assert.equal(
    clean(
      '@coordinator [checkpoint] C:\\Users\\ci\\projects\\swarm-board\\packages\\checkout\\services\\ledger\\src\\operations\\reconcile\\jobs\\packages\\workers\\billing\\invoice.ts fixed double billing #12',
    ),
    'C:\\Users\\ci\\projects\\swarm-board\\packages\\checkout\\services\\ledger\\src\\operations\\reconcile\\jobs\\packages\\workers\\billing\\invoice.ts fixed double billing #12',
  )
  assert.equal(
    clean('Updated C:\\Users\\dev\\app\\src\\billing\\invoice.ts cleanly'),
    'Updated C:\\Users\\dev\\app\\src\\billing\\invoice.ts cleanly',
  )
  assert.equal(
    clean('Updated `C:\\Users\\dev\\app\\src\\billing\\invoice.ts` cleanly'),
    'Updated C:\\Users\\dev\\app\\src\\billing\\invoice.ts cleanly',
  )
  assert.equal(
    clean('Updated C:/Users/dev/app/src/billing/invoice.ts cleanly'),
    'Updated C:/Users/dev/app/src/billing/invoice.ts cleanly',
  )
  assert.equal(
    clean('Fixed C:\\Users\\dev\\app\\src\\billing\\invoice.ts:42 crash'),
    'Fixed C:\\Users\\dev\\app\\src\\billing\\invoice.ts:42 crash',
  )
  assert.equal(clean('Updated C:\\app\\invoice.ts.'), 'Updated C:\\app\\invoice.ts.')
  assert.equal(
    clean('@all [done] \\\\build01\\drop\\prod\\reports\\audit.json no errors #12'),
    '\\\\build01\\drop\\prod\\reports\\audit.json no errors #12',
  )
})

test('cleanPreview keeps unrooted bare paths, bracketed dynamic routes, Markdown links, parenthesized paths, and key= assignments literal', () => {
  assert.equal(
    clean(
      '@coordinator [checkpoint] apps/customer-portal/src/app/[locale]/(dashboard)/organizations/[organizationId]/settings/notifications/channels/email/preferences/page.tsx fixed blank settings page #12',
    ),
    'apps/customer-portal/src/app/[locale]/(dashboard)/organizations/[organizationId]/settings/notifications/channels/email/preferences/page.tsx fixed blank settings page #12',
  )
  assert.equal(clean('Updated app/api/[id]/route.ts handler'), 'Updated app/api/[id]/route.ts handler')
  assert.equal(clean('Updated `app/api/[id]/route.ts` handler'), 'Updated app/api/[id]/route.ts handler')
  assert.equal(clean('Fixed pages/[slug]/index.tsx:18 render'), 'Fixed pages/[slug]/index.tsx:18 render')
  assert.equal(clean('@all [checkpoint] 修正 src/app/验证/路径.py，已通过 #12 🚀'), '修正 src/app/验证/路径.py，已通过 #12 🚀')
  assert.equal(clean('[trace](reports/build/job/trace.txt) complete #12'), '[trace](reports/build/job/trace.txt) complete #12')
  assert.equal(
    clean('@all [done] [latency plot](https://example.org/runs/5/report.svg?all=1#panel) confirmed #12'),
    '[latency plot](https://example.org/runs/5/report.svg?all=1#panel) confirmed #12',
  )
  assert.equal(
    clean('Updated (src/a/b/c.ts) and path=src/a/b/d.ts cleanly'),
    'Updated (src/a/b/c.ts) and path=src/a/b/d.ts cleanly',
  )
  assert.equal(clean('Run --config=/home/dev/app/config.yaml cleanly'), 'Run --config=/home/dev/app/config.yaml cleanly')
})

test('cleanPreview keeps root-relative routes, query/fragment URLs, and extensionless paths untouched', () => {
  assert.equal(clean('GET /swarms/sw1/messages?before_seq=100 failed'), 'GET /swarms/sw1/messages?before_seq=100 failed')
  assert.equal(clean('GET /api/report.json?x=1#top failed'), 'GET /api/report.json?x=1#top failed')
  assert.equal(clean('POST /api/v1/items/42&retry=1 failed'), 'POST /api/v1/items/42&retry=1 failed')
  assert.equal(clean('See /docs/v1/index.html#intro for details'), 'See /docs/v1/index.html#intro for details')
  assert.equal(clean('GET login?next=/a/b/c.html failed'), 'GET login?next=/a/b/c.html failed')
  assert.equal(clean('POST items?file=/a/b/c.json failed'), 'POST items?file=/a/b/c.json failed')
  assert.equal(clean('?file=/a/b/c.json'), '?file=/a/b/c.json')
  assert.equal(clean('See a&b=/c/d/e.json now'), 'See a&b=/c/d/e.json now')
  assert.equal(clean('See #sec=/a/b/c.json now'), 'See #sec=/a/b/c.json now')
  assert.equal(
    clean('@all [done] services/checkout/windows-agent/build/Makefile now builds #12'),
    'services/checkout/windows-agent/build/Makefile now builds #12',
  )
  assert.equal(clean('Updated pages/[slug]/edit handler'), 'Updated pages/[slug]/edit handler')
  assert.equal(clean('Updated pages/[slug]/ route'), 'Updated pages/[slug]/ route')
})

test('cleanPreview keeps leading-/ routes and paths literal after both HTTP verbs and ordinary uppercase words', () => {
  for (const verb of ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS']) {
    assert.equal(clean(`${verb} /api/v2/export.json returned 404 #12`), `${verb} /api/v2/export.json returned 404 #12`)
    assert.equal(clean(`${verb} \`/api/v2/export.json\` returned 404 #12`), `${verb} /api/v2/export.json returned 404 #12`)
  }
  for (const word of ['TODO', 'FIX', 'WIP', 'CHECK', 'FIXED', 'NOTE', 'OOM']) {
    assert.equal(clean(`${word} /home/dev/app/a.py #12`), `${word} /home/dev/app/a.py #12`)
    assert.equal(clean(`${word} \`/home/dev/app/a.py\` #12`), `${word} /home/dev/app/a.py #12`)
  }
})

test('cleanPreview keeps two-segment unrooted prose slash-lists and remote @-paths untouched', () => {
  assert.equal(clean('Verified React/Vue.js compatibility'), 'Verified React/Vue.js compatibility')
  assert.equal(clean('Updated desktop/plugin.js cleanly'), 'Updated desktop/plugin.js cleanly')
  assert.equal(clean('Copied user@my-host/a/b.py safely'), 'Copied user@my-host/a/b.py safely')
})

test('cleanPreview keeps leading glob wildcards intact', () => {
  assert.equal(clean('**/*.test.mjs still matches generated tests'), '**/*.test.mjs still matches generated tests')
})

test('cleanPreview unwraps inline code spans verbatim, keeps paths in code spans literal, and protects unclosed trailing cut code spans', () => {
  assert.equal(clean('Keep `a **b** c` literal'), 'Keep a **b** c literal')
  assert.equal(clean('**Fixed `a **b** c` bug**'), '**Fixed a **b** c bug**')
  assert.equal(
    clean('@all [done] `C:\\Users\\dev\\app\\src\\billing\\invoice.ts` fixed #12'),
    'C:\\Users\\dev\\app\\src\\billing\\invoice.ts fixed #12',
  )
  assert.equal(
    clean('@all [done] `/Users/qa/My Project/src/main.py` fixed #12'),
    '/Users/qa/My Project/src/main.py fixed #12',
  )
  assert.equal(
    clean('@all [checkpoint] 修正 `src/app/验证/路径.py`，已通过 #12 🚀'),
    '修正 src/app/验证/路径.py，已通过 #12 🚀',
  )
  assert.equal(
    clean('Check `git diff /a/b/report.json -- /c/d/other.file'),
    'Check git diff /a/b/report.json -- /c/d/other.file',
  )
  assert.equal(
    clean('@coordinator [done] Check `git diff /a/b/report.json -- /c/d/other.file'),
    'Check git diff /a/b/report.json -- /c/d/other.file',
  )
  assert.equal(clean('\uE000``\uE0009\uE000```\uE000 `a`'), '\uE000\uE0009\uE000\uE000 a')
  assert.equal(clean('\uE000``\uE0000\uE000```\uE000 `a`'), '\uE000\uE0000\uE000\uE000 a')
  assert.equal(clean('Keep `\uE0000\uE001` literal'), 'Keep \uE0000\uE001 literal')
  assert.equal(clean('Prefix \uE0000\uE001 and `code`'), 'Prefix \uE0000\uE001 and code')
})

test('cleanPreview keeps bold-wrapped leading markers and mentions literal', () => {
  assert.equal(clean('**[done]** Tests pass'), '**[done]** Tests pass')
  assert.equal(clean('**[checkpoint]** Halfway through'), '**[checkpoint]** Halfway through')
  assert.equal(clean('**@coordinator** Fixed retry loop'), '**@coordinator** Fixed retry loop')
  assert.equal(clean('**@all** Build is green'), '**@all** Build is green')
  assert.equal(clean('**@coordinator [done]** Shipped fix'), '**@coordinator [done]** Shipped fix')
  assert.equal(clean('@all **[done]** Fixed #12'), '**[done]** Fixed #12')
  assert.equal(clean('**[stall]** Waiting on lock'), '**[stall]** Waiting on lock')
  assert.equal(clean('**[done]**'), '**[done]**')
})

test('Colony card keeps long Windows, backticked local paths, and bracketed dynamic routes literal up to the 120-char cut, and contrasts unloaded vs loaded exact 120-char path posts', async () => {
  const winFull =
    '@coordinator [checkpoint] C:\\Users\\ci\\projects\\swarm-board\\packages\\checkout\\services\\ledger\\src\\operations\\reconcile\\jobs\\packages\\workers\\billing\\invoice.ts fixed double billing #12'
  const winPrefix = Array.from(winFull).slice(0, 120).join('')
  assert.equal(Array.from(winPrefix).length, 120)
  assert.equal(winPrefix.includes('invoice.ts'), false)

  const backtickFull =
    '@coordinator [checkpoint] `/home/ci/work/customer-portal/projects/website/apps/frontend/src/features/customers/organizations/settings/notifications/channels/email/preferences/page.tsx` fixed blank settings page #12'
  const backtickPrefix = Array.from(backtickFull).slice(0, 120).join('')
  assert.equal(Array.from(backtickPrefix).length, 120)
  assert.equal(backtickPrefix.includes('page.tsx'), false)

  const routeFull =
    '@coordinator [checkpoint] apps/customer-portal/src/app/[locale]/(dashboard)/organizations/[organizationId]/settings/notifications/channels/email/preferences/page.tsx fixed blank settings page #12'
  const routePrefix = Array.from(routeFull).slice(0, 120).join('')
  assert.equal(Array.from(routePrefix).length, 120)
  assert.equal(routePrefix.includes('page.tsx'), false)

  const exact120Path = `@coordinator [checkpoint] /home/dev/work/${'a'.repeat(52)}/reports/lint.json 0 errors`
  assert.equal(Array.from(exact120Path).length, 120)

  const posts = Array.from({ length: 204 }, (_, i) => {
    if (i === 0) return { author: 'w-unloaded-exact', text: exact120Path }
    if (i === 200) return { author: 'w-loaded-exact', text: exact120Path }
    if (i === 201) return { author: 'w-win', text: winFull }
    if (i === 202) return { author: 'w-route', text: routeFull }
    if (i === 203) return { author: 'w-backtick', text: backtickFull }
    return { author: 'coordinator', text: `post ${i + 1}` }
  })

  const { env, card } = await openColonyCard({
    plan: {
      goal: 'Ship path and boundary fixes',
      threads: [
        {
          title: 'Paths',
          tasks: [
            { title: 'Windows path', owner: 'w-win' },
            { title: 'Backticked path', owner: 'w-backtick' },
            { title: 'Dynamic route', owner: 'w-route' },
            { title: 'Unloaded exact 120', owner: 'w-unloaded-exact' },
            { title: 'Loaded exact 120', owner: 'w-loaded-exact' },
          ],
        },
      ],
    },
    members: [
      member('coordinator', { role: 'coordinator', status: 'working' }),
      member('w-win', { status: 'working', last_post_seq: 202, last_post_preview: winPrefix }),
      member('w-route', { status: 'working', last_post_seq: 203, last_post_preview: routePrefix }),
      member('w-backtick', { status: 'working', last_post_seq: 204, last_post_preview: backtickPrefix }),
      member('w-unloaded-exact', { status: 'working', last_post_seq: 1, last_post_preview: exact120Path }),
      member('w-loaded-exact', { status: 'working', last_post_seq: 201, last_post_preview: exact120Path }),
    ],
    posts,
  })
  cleanups.push(() => env.unload())

  const winEl = colonyRowPreview(card, 'w-win', 'Windows path')
  assert.equal(
    textOf(winEl),
    'C:\\Users\\ci\\projects\\swarm-board\\packages\\checkout\\services\\ledger\\src\\operations\\reconcile\\jobs\\packages\\workers\\billin…',
  )
  assert.equal(winEl.getAttribute('title'), winFull)

  const backtickEl = colonyRowPreview(card, 'w-backtick', 'Backticked path')
  assert.equal(
    textOf(backtickEl),
    '/home/ci/work/customer-portal/projects/website/apps/frontend/src/features/customers/organizations/settings/notifications…',
  )
  assert.equal(backtickEl.getAttribute('title'), backtickFull)

  const routeEl = colonyRowPreview(card, 'w-route', 'Dynamic route')
  assert.equal(
    textOf(routeEl),
    'apps/customer-portal/src/app/[locale]/(dashboard)/organizations/[organizationId]/settings/notifications/channels/email/p…',
  )
  assert.equal(routeEl.getAttribute('title'), routeFull)

  const unloadedExactEl = colonyRowPreview(card, 'w-unloaded-exact', 'Unloaded exact 120')
  assert.equal(textOf(unloadedExactEl), `/home/dev/work/${'a'.repeat(52)}/reports/lint.json 0 errors…`)
  assert.equal(unloadedExactEl.getAttribute('title'), exact120Path)

  const loadedExactEl = colonyRowPreview(card, 'w-loaded-exact', 'Loaded exact 120')
  assert.equal(textOf(loadedExactEl), `/home/dev/work/${'a'.repeat(52)}/reports/lint.json 0 errors`)
  assert.equal(textOf(loadedExactEl).endsWith('…'), false)
  assert.equal(loadedExactEl.getAttribute('title'), exact120Path)
})

test('Colony card cleans live rows but keeps historical Replay frames raw as on main', async () => {
  const workerRaw = '@coordinator [done] `src/api/worker.ts` Fixed `retry()` after #1.'
  const longReplayPost = `@coordinator [checkpoint] /home/dev/app/${'a'.repeat(53)}/reports/lint.json 0 errors and 2 warnings.`
  const longReplayPrefix = longReplayPost.slice(0, 120)
  assert.equal(longReplayPrefix.length, 120)

  const { env, pane, card: liveCard } = await openColonyCard({
    plan: {
      goal: 'Ship retries',
      threads: [
        {
          title: 'Retries',
          tasks: [
            { title: 'Fix retries', owner: 'impl-1' },
            { title: 'Audit lint', owner: 'impl-2' },
          ],
        },
      ],
    },
    members: [
      member('coordinator', { role: 'coordinator', status: 'working' }),
      member('impl-1', { status: 'done', run_state: 'stopped', last_post_seq: 3, last_post_preview: workerRaw }),
      member('impl-2', { status: 'working', last_post_seq: 2, last_post_preview: longReplayPrefix }),
    ],
    posts: [
      { author: 'coordinator', text: '@impl-1 start' },
      { author: 'impl-2', text: longReplayPost },
      { author: 'impl-1', text: workerRaw },
      { author: 'coordinator', text: '@impl-1 reviewed' },
    ],
  })
  cleanups.push(() => env.unload())

  // Live Colony card cleans both rows.
  const liveImpl1 = colonyRowPreview(liveCard, 'impl-1', 'Fix retries')
  assert.equal(textOf(liveImpl1), 'src/api/worker.ts Fixed retry() after #1.')
  assert.equal(liveImpl1.getAttribute('title'), workerRaw)

  const liveImpl2 = colonyRowPreview(liveCard, 'impl-2', 'Audit lint')
  assert.equal(textOf(liveImpl2), `/home/dev/app/${'a'.repeat(53)}/reports/lint.json 0 errors and 2 warnings.`)

  // Step Back from #4 to historical Replay frame #3.
  const backBtn = pane.querySelector('[data-replay-control="back"]')
  assert.equal(backBtn !== null, true, 'replay Back button exists')
  await click(backBtn)
  const summary = pane.querySelector('[data-graph-summary]')
  assert.equal(summary !== null, true, 'graph summary exists')
  assert.equal(summary.getAttribute('data-replay-position'), '3')

  let replayCard = pane.querySelector('[data-colony-card="job:Worker"]')
  if (!replayCard) {
    const cellBtn = pane.querySelector('[data-colony-cell-btn="job:Worker"]')
    assert.equal(cellBtn !== null, true, 'Worker cell button exists in replay')
    await click(cellBtn)
    replayCard = pane.querySelector('[data-colony-card="job:Worker"]')
  }
  assert.equal(replayCard !== null, true, 'historical colony card for job:Worker')

  // Historical Replay card renders exact raw last_post_preview as on main (no cleaning, no full-post expansion).
  const replayImpl1 = colonyRowPreview(replayCard, 'impl-1', 'Fix retries')
  assert.equal(textOf(replayImpl1), workerRaw)
  assert.equal(replayImpl1.getAttribute('title'), workerRaw)

  const replayImpl2 = colonyRowPreview(replayCard, 'impl-2', 'Audit lint')
  assert.equal(textOf(replayImpl2), longReplayPrefix)
  assert.equal(replayImpl2.getAttribute('title'), longReplayPrefix)

  // Returning to Live restores cleaned preview and full original post in hover title.
  const liveBtn = pane.querySelector('[data-replay-control="live"]')
  assert.equal(liveBtn !== null, true, 'replay Live button exists')
  await click(liveBtn)
  let resumedCard = pane.querySelector('[data-colony-card="job:Worker"]')
  if (!resumedCard) {
    const cellBtn = pane.querySelector('[data-colony-cell-btn="job:Worker"]')
    assert.equal(cellBtn !== null, true, 'Worker cell button exists after returning to live')
    await click(cellBtn)
    resumedCard = pane.querySelector('[data-colony-card="job:Worker"]')
  }
  assert.equal(resumedCard !== null, true, 'live colony card reopened')
  assert.equal(textOf(colonyRowPreview(resumedCard, 'impl-1', 'Fix retries')), 'src/api/worker.ts Fixed retry() after #1.')
  assert.equal(colonyRowPreview(resumedCard, 'impl-2', 'Audit lint').getAttribute('title'), longReplayPost)
})

// -- 4. Shared 176-opening adversarial table (t303-review-r1.md) ----------------------------------

const ADVERSARIAL_OPENINGS = [
  // M1-M26: Routing, markers, headings, lists and emphasis
  ['M1', '@coordinator @planner [done] **Fixed** timeout #12', '**Fixed** timeout #12'],
  ['M2', '[done] #4 @coordinator @verifier Fixed retry #12', '#4 Fixed retry #12'],
  ['M3', '[done] #4 @coordinator @p…', '#4'],
  ['M4', '**@coordinator** **[checkpoint]** #4: @all Half done #12', '**@coordinator** **[checkpoint]** #4: @all Half done #12'],
  ['M5', '**[done]** ## **Fixed** checkout #12', '**[done]** ## **Fixed** checkout #12'],
  ['M6', '@all [stall] Pending sign-off @qa #12', '[stall] Pending sign-off @qa #12'],
  ['M7', '@all **[blocked]** Retry requires approval #12', '**[blocked]** Retry requires approval #12'],
  ['M8', '@all — [checkpoint]\n- **Shipped** audit log #12', '**Shipped** audit log #12'],
  ['M9', '@impl-1, @qa: 1. Test suite passed (#12)', '1. Test suite passed (#12)'],
  ['M10', '[done] #17; @all Verify #12 against #3', '#17; Verify #12 against #3'],
  ['M11', '### #12 @qa [DONE] — CI green #19', '#12 CI green #19'],
  ['M12', '**@coordinator [done]** `parse()` ready #12', '**@coordinator [done]** parse() ready #12'],
  ['M13', '@all [checkpoint] [warn] Contact @ci on #12', '[warn] Contact @ci on #12'],
  ['M14', '@all [done] 404. Retrying with a fresh cache #12', '404. Retrying with a fresh cache #12'],
  ['M15', '@all **[done]**: #12 fixed the queue', '**[done]**: #12 fixed the queue'],
  ['M16', '@qa [checkpoint] #4, @dev #5: Changes verified #12', '#4, #5: Changes verified #12'],
  ['M17', '@coordinator [checkpoint] 503. Upstream unavailable #12', '503. Upstream unavailable #12'],
  ['M18', '[done] @all #12', '#12'],
  ['M19', '@all **[stall]** Missing fixture #12', '**[stall]** Missing fixture #12'],
  ['M20', '@all #12 @ops [done] **No** regressions', '#12 **No** regressions'],
  ['M21', '@coordinator [done] **404.** Retrying with a fresh cache #12', '**404.** Retrying with a fresh cache #12'],
  ['M22', '@coordinator [done] **503.** Upstream unavailable #12', '**503.** Upstream unavailable #12'],
  ['M23', '@coordinator [done] **200.** Upstream available #12', '**200.** Upstream available #12'],
  ['M24', '@coordinator [done] **[done]** API returned 404. Retrying #12', '**[done]** API returned 404. Retrying #12'],
  ['M25', '@coordinator [done] **[checkpoint]** 429. Rate limited #12', '**[checkpoint]** 429. Rate limited #12'],
  ['M26', '@coordinator [done] 1. **Fixed** billing #12', '1. **Fixed** billing #12'],

  // P1-P25: Bare local files, OS variants and path controls
  [
    'P1',
    '@coordinator [checkpoint] C:\\Users\\ci\\projects\\swarm-board\\packages\\checkout\\services\\ledger\\src\\operations\\reconcile\\jobs\\packages\\workers\\billing\\invoice.ts fixed double billing #12',
    'C:\\Users\\ci\\projects\\swarm-board\\packages\\checkout\\services\\ledger\\src\\operations\\reconcile\\jobs\\packages\\workers\\billing\\invoice.ts fixed double billing #12',
  ],
  [
    'P2',
    '@coordinator [checkpoint] apps/customer-portal/src/app/[locale]/(dashboard)/organizations/[organizationId]/settings/notifications/channels/email/preferences/page.tsx fixed blank settings page #12',
    'apps/customer-portal/src/app/[locale]/(dashboard)/organizations/[organizationId]/settings/notifications/channels/email/preferences/page.tsx fixed blank settings page #12',
  ],
  [
    'P3',
    '@coordinator [checkpoint] /home/ci/work/customer-portal/projects/website/apps/frontend/src/features/customers/organizations/settings/notifications/channels/email/preferences/page.tsx fixed blank settings page #12',
    '/home/ci/work/customer-portal/projects/website/apps/frontend/src/features/customers/organizations/settings/notifications/channels/email/preferences/page.tsx fixed blank settings page #12',
  ],
  ['P4', '@coordinator [done] Patched D:/build/reports/worker.ps1:15:9 #12', 'Patched D:/build/reports/worker.ps1:15:9 #12'],
  ['P5', '@coordinator [done] Checked \\\\build01\\drop\\prod\\reports\\audit.json clean #12', 'Checked \\\\build01\\drop\\prod\\reports\\audit.json clean #12'],
  ['P6', '@coordinator [done] Patched .\\tools\\lint.cmd:52-56 #12', 'Patched .\\tools\\lint.cmd:52-56 #12'],
  ['P7', '@coordinator [done] Rebuilt ..\\apps\\node\\cache.dll #12', 'Rebuilt ..\\apps\\node\\cache.dll #12'],
  ['P8', '@coordinator [done] Inspected /Users/qa/app/src/main.swift:73 #12', 'Inspected /Users/qa/app/src/main.swift:73 #12'],
  ['P9', '@coordinator [done] Changed ~/Library/App/config.toml #12', 'Changed ~/Library/App/config.toml #12'],
  ['P10', '@coordinator [done] Run --config=./configs/build.yaml #12', 'Run --config=./configs/build.yaml #12'],
  ['P11', '@coordinator [done] Fixed ../common/lib/foo.py:42:3 #12', 'Fixed ../common/lib/foo.py:42:3 #12'],
  ['P12', '@coordinator [done] Fixed pages/[slug]/index.tsx:18 #12', 'Fixed pages/[slug]/index.tsx:18 #12'],
  ['P13', '@coordinator [done] Updated app/(admin)/users/[id]/page.tsx. #12', 'Updated app/(admin)/users/[id]/page.tsx. #12'],
  ['P14', '@coordinator [done] Changed [trace](reports/build/job/trace.txt) #12', 'Changed [trace](reports/build/job/trace.txt) #12'],
  ['P15', '@coordinator [done] 📦 Rebuilt (src/app/main.c), tests passed #12', '📦 Rebuilt (src/app/main.c), tests passed #12'],
  ['P16', '@coordinator [done] Ran /usr/local/bin/node cleanly #12', 'Ran /usr/local/bin/node cleanly #12'],
  ['P17', '@coordinator [done] services/checkout/windows-agent/build/Makefile now builds #12', 'services/checkout/windows-agent/build/Makefile now builds #12'],
  ['P18', '@coordinator [done] Run /review before merge #12', 'Run /review before merge #12'],
  ['P19', '@coordinator [done] Checked path=/home/dev/lib/b.ts:10-12 #12', 'Checked path=/home/dev/lib/b.ts:10-12 #12'],
  ['P20', '@coordinator [done] Fixed ./.github/workflows/build.yml:9. #12', 'Fixed ./.github/workflows/build.yml:9. #12'],
  ['P21', '@coordinator [done] Updated desktop/plugin.js cleanly #12', 'Updated desktop/plugin.js cleanly #12'],
  ['P22', '@coordinator [done] Rebuilt ../../libs/engine.min.js #12', 'Rebuilt ../../libs/engine.min.js #12'],
  ['P23', '@coordinator [done] Read file:///Users/test/lib/app.ts #12', 'Read file:///Users/test/lib/app.ts #12'],
  ['P24', '@coordinator [done] Fixed /home/dev/app/request.py:42:1-44:2 #12', 'Fixed /home/dev/app/request.py:42:1-44:2 #12'],
  ['P25', '@coordinator [done] No changes to //cdn.example.com/assets/run.js #12', 'No changes to //cdn.example.com/assets/run.js #12'],

  // Q1-Q3: Backticked long paths from the prior review
  [
    'Q1',
    '@coordinator [checkpoint] `C:\\Users\\ci\\projects\\swarm-board\\packages\\checkout\\services\\ledger\\src\\operations\\reconcile\\jobs\\packages\\workers\\billing\\invoice.ts` fixed double billing #12',
    'C:\\Users\\ci\\projects\\swarm-board\\packages\\checkout\\services\\ledger\\src\\operations\\reconcile\\jobs\\packages\\workers\\billing\\invoice.ts fixed double billing #12',
  ],
  [
    'Q2',
    '@coordinator [checkpoint] `apps/customer-portal/src/app/[locale]/(dashboard)/organizations/[organizationId]/settings/notifications/channels/email/preferences/page.tsx` fixed blank settings page #12',
    'apps/customer-portal/src/app/[locale]/(dashboard)/organizations/[organizationId]/settings/notifications/channels/email/preferences/page.tsx fixed blank settings page #12',
  ],
  [
    'Q3',
    '@coordinator [checkpoint] `/home/ci/work/customer-portal/projects/website/apps/frontend/src/features/customers/organizations/settings/notifications/channels/email/preferences/page.tsx` fixed blank settings page #12',
    '/home/ci/work/customer-portal/projects/website/apps/frontend/src/features/customers/organizations/settings/notifications/channels/email/preferences/page.tsx fixed blank settings page #12',
  ],

  // U1-U41: URLs, root-relative routes and query strings
  ['U1', '@coordinator [done] GET /swarms/sw1/messages?before_seq=100 failed #12', 'GET /swarms/sw1/messages?before_seq=100 failed #12'],
  ['U2', '@coordinator [done] GET /api/report.json?x=1#top failed #12', 'GET /api/report.json?x=1#top failed #12'],
  ['U3', '@coordinator [done] POST /api/v1/items/42&retry=1 failed #12', 'POST /api/v1/items/42&retry=1 failed #12'],
  ['U4', '@coordinator [done] GET /jobs/31/build.json?next=/a/b/c.csv returned 404 #12', 'GET /jobs/31/build.json?next=/a/b/c.csv returned 404 #12'],
  ['U5', '@coordinator [done] GET /swarms/sw1/messages failed #12', 'GET /swarms/sw1/messages failed #12'],
  ['U6', '@coordinator [done] See /docs/v1/index.html#intro now #12', 'See /docs/v1/index.html#intro now #12'],
  ['U7', '@coordinator [done] GET login?next=/a/b/c.html failed #12', 'GET login?next=/a/b/c.html failed #12'],
  ['U8', '@coordinator [done] POST items?file=/a/b/c.json failed #12', 'POST items?file=/a/b/c.json failed #12'],
  ['U9', '@coordinator [done] GET /api/v2/export.json returned 404 #12', 'GET /api/v2/export.json returned 404 #12'],
  ['U10', '@coordinator [done] GET /reports/latest.csv? returned 400 #12', 'GET /reports/latest.csv? returned 400 #12'],
  ['U11', '@coordinator [done] Check https://example.org/a/b/job.json?state=open&n=4#info now #12', 'Check https://example.org/a/b/job.json?state=open&n=4#info now #12'],
  ['U12', '@coordinator [done] Reproduced at https://[::1]/api/v1/worker.json today #12', 'Reproduced at https://[::1]/api/v1/worker.json today #12'],
  ['U13', '@coordinator [done] See https://example.org/docs/(stable)/ref/index.html here #12', 'See https://example.org/docs/(stable)/ref/index.html here #12'],
  ['U14', '@coordinator [done] See https://docs.example.org/a/b.jpg?next=/r/s.js for detail #12', 'See https://docs.example.org/a/b.jpg?next=/r/s.js for detail #12'],
  ['U15', '@coordinator [done] [latency plot](https://example.org/runs/5/report.svg?all=1#panel) confirmed #12', '[latency plot](https://example.org/runs/5/report.svg?all=1#panel) confirmed #12'],
  ['U16', '@coordinator [done] Reviewed www.example.org/docs/v2/setup.html offline #12', 'Reviewed www.example.org/docs/v2/setup.html offline #12'],
  ['U17', '@coordinator [done] Follow https://example.org/users/alice/report.csv, then retry #12', 'Follow https://example.org/users/alice/report.csv, then retry #12'],
  ['U18', '@coordinator [done] Open <https://example.com/api/v1/details.xml?x=4> #12', 'Open <https://example.com/api/v1/details.xml?x=4> #12'],
  ['U19', '@coordinator [done] Downloaded s3://archive/raw/job/trace.json #12', 'Downloaded s3://archive/raw/job/trace.json #12'],
  ['U20', '@coordinator [done] See /swarms/sw1/messages?redirect=/staging/v2/run.json now #12', 'See /swarms/sw1/messages?redirect=/staging/v2/run.json now #12'],
  ['U21', '@coordinator [done] GET /api/build.json?locale=pt-BR&file=x.ts returned 200 #12', 'GET /api/build.json?locale=pt-BR&file=x.ts returned 200 #12'],
  ['U22', '@coordinator [done] Checked /api/foo.json=cache with curl #12', 'Checked /api/foo.json=cache with curl #12'],
  ['U23', '@coordinator [done] GET /api/ping.json#v1 returned 503 #12', 'GET /api/ping.json#v1 returned 503 #12'],
  ['U24', '@coordinator [done] Fetched https://[::1]/api/v1/worker.json?x=1 locally #12', 'Fetched https://[::1]/api/v1/worker.json?x=1 locally #12'],
  ['U25', '@coordinator [done] Try https://example.org/?next=(qa)/api/health.json again #12', 'Try https://example.org/?next=(qa)/api/health.json again #12'],
  ['U26', '@coordinator [done] Read docs.example.com/dev/config.yaml again #12', 'Read docs.example.com/dev/config.yaml again #12'],
  ['U27', '@coordinator [done] GET /static/fonts.woff2?version=1.2.3 succeeded #12', 'GET /static/fonts.woff2?version=1.2.3 succeeded #12'],
  ['U28', "@coordinator [done] GET /api/files?$filter=eq(path,'reports/daily/bill.csv') failed #12", "GET /api/files?$filter=eq(path,'reports/daily/bill.csv') failed #12"],
  ['U29', "@coordinator [done] See https://api.example.org/v1/files?key='alpha/doc/readme.md' before deploy #12", "See https://api.example.org/v1/files?key='alpha/doc/readme.md' before deploy #12"],
  ['U30', "@coordinator [done] See https://example.org/docs/O'Reilly/tools/install.html for help #12", "See https://example.org/docs/O'Reilly/tools/install.html for help #12"],
  ['U31', "@coordinator [done] GET /api/user/O'Reilly/photos/main.jpg?size=32 failed #12", "GET /api/user/O'Reilly/photos/main.jpg?size=32 failed #12"],
  ['U32', '@coordinator [done] GET /api/log.json?file=src/a/b/c.ts retry #12', 'GET /api/log.json?file=src/a/b/c.ts retry #12'],
  ['U33', '@coordinator [done] GET /api/report.json?path=/tmp/a/snapshot.json and /health passed #12', 'GET /api/report.json?path=/tmp/a/snapshot.json and /health passed #12'],
  ['U34', '@coordinator [done] GET /api/v1/messages.json? returned 503 #12', 'GET /api/v1/messages.json? returned 503 #12'],
  ['U35', '@coordinator [done] GET /api/v2/counters.json still fails #12', 'GET /api/v2/counters.json still fails #12'],
  ['U36', "@coordinator [done] GET /api/v1/files?$filter=path%20eq%20'team/ios/build.swift' failed #12", "GET /api/v1/files?$filter=path%20eq%20'team/ios/build.swift' failed #12"],
  ['U37', '@coordinator [done] GET /api/v1/sales.json?sort=desc&lang=pt-BR returned 500 #12', 'GET /api/v1/sales.json?sort=desc&lang=pt-BR returned 500 #12'],
  ['U38', '@coordinator [done] Compare https://docs.example.org/guides/(core)/v1/main.yaml now #12', 'Compare https://docs.example.org/guides/(core)/v1/main.yaml now #12'],
  ['U39', '@coordinator [done] Read //docs.example.org/alpha/beta/page.html #12', 'Read //docs.example.org/alpha/beta/page.html #12'],
  ['U40', '@coordinator [done] See https://example.org/a/b/file.pdf?lang=en#page=2 #12', 'See https://example.org/a/b/file.pdf?lang=en#page=2 #12'],
  ['U41', '@coordinator [done] GET /api/report.json?file=/opt/ci/test.csv&sort=desc confirmed #12', 'GET /api/report.json?file=/opt/ci/test.csv&sort=desc confirmed #12'],

  // G1-G15: Wildcards, globs and punctuation
  ['G1', '@coordinator [done] **/*.test.mjs still matches generated tests #12', '**/*.test.mjs still matches generated tests #12'],
  ['G2', '@coordinator [done] Excluded **/tmp/*.json and **/*.bak #12', 'Excluded **/tmp/*.json and **/*.bak #12'],
  ['G3', '@coordinator [done] src/**/generated/**/*.tsx unaffected #12', 'src/**/generated/**/*.tsx unaffected #12'],
  ['G4', '@coordinator [done] Use a/**/b/** for test files #12', 'Use a/**/b/** for test files #12'],
  ['G5', '@coordinator [done] Match logs/2026/[0-9].json only #12', 'Match logs/2026/[0-9].json only #12'],
  ['G6', '@coordinator [done] Use tests/desktop/[ab].test.mjs to select both files #12', 'Use tests/desktop/[ab].test.mjs to select both files #12'],
  ['G7', '@coordinator [done] Glob src/*/a.ts still matches #12', 'Glob src/*/a.ts still matches #12'],
  ['G8', '@coordinator [done] **Cut bold prefix left in report #12', '**Cut bold prefix left in report #12'],
  ['G9', '@coordinator [done] Use src/??/components/*.ts now #12', 'Use src/??/components/*.ts now #12'],
  ['G10', '@coordinator [done] Uses 2 ** 8 buckets #12', 'Uses 2 ** 8 buckets #12'],
  ['G11', '@coordinator [done] **/dist/** remains excluded #12', '**/dist/** remains excluded #12'],
  ['G12', '@coordinator [done] Matched src/[a-z]/index.ts in 3 folders #12', 'Matched src/[a-z]/index.ts in 3 folders #12'],
  ['G13', '@coordinator [done] Use **/scripts/*.sh before release #12', 'Use **/scripts/*.sh before release #12'],
  ['G14', '@coordinator [done] Copied artifacts from dist/**/*.json #12', 'Copied artifacts from dist/**/*.json #12'],
  ['G15', '@coordinator [done] `tests/desktop/[ab].test.mjs` selects two tests #12', 'tests/desktop/[ab].test.mjs selects two tests #12'],

  // C1-C24: Inline code, whitespace and literal markers
  ['C1', '@coordinator [done] `a **b** c` left literal #12', 'a **b** c left literal #12'],
  ['C2', '@coordinator [done] **Fixed `a **b** c` bug** #12', '**Fixed a **b** c bug** #12'],
  ['C3', '@coordinator [done] Keep `src/a/b/c.ts:11` as written #12', 'Keep src/a/b/c.ts:11 as written #12'],
  ['C4', '@coordinator [done] Check ``foo`bar`` output #12', 'Check foo`bar output #12'],
  ['C5', '@coordinator [done] `@all` is reserved #12', '@all is reserved #12'],
  ['C6', '@coordinator [done] `[done]` stays literal #12', '[done] stays literal #12'],
  ['C7', '@coordinator [done] `**/*.test.mjs` still selects 3 tests #12', '**/*.test.mjs still selects 3 tests #12'],
  ['C8', '@coordinator [done] Use `subtotal - discount` before tax #12', 'Use subtotal - discount before tax #12'],
  ['C9', '@coordinator [done] Filter `x === "a  b"` failed #12', 'Filter x === "a  b" failed #12'],
  ['C10', '@coordinator [done] Keep `s.split("  ")` unchanged #12', 'Keep s.split("  ") unchanged #12'],
  ['C11', '@coordinator [done] Parser requires `printf "a\tb"` #12', 'Parser requires printf "a\tb" #12'],
  ['C12', '@coordinator [done] Expect `1  2` in report #12', 'Expect 1  2 in report #12'],
  ['C13', '@coordinator [done] `/Users/qa/My Project/src/main.py` fixed #12', '/Users/qa/My Project/src/main.py fixed #12'],
  ['C14', '@coordinator [done] Preserved `#12` in `src/a/b/c.py` #12', 'Preserved #12 in src/a/b/c.py #12'],
  ['C15', '@coordinator [done] Check `a;b` and `curl -I /api` #12', 'Check a;b and curl -I /api #12'],
  ['C16', '@coordinator [done] `a && b` and `**@all**` stay literal #12', 'a && b and **@all** stay literal #12'],
  ['C17', '@coordinator [done] Keep `a ** b` separate from **bold** #12', 'Keep a ** b separate from **bold** #12'],
  ['C18', '@coordinator [done] `key == "two  spaces"` must remain true #12', 'key == "two  spaces" must remain true #12'],
  ['C19', '@coordinator [done] Use `total - refunded` in checkout #12', 'Use total - refunded in checkout #12'],
  ['C20', '@coordinator [done] Use `SELECT 1; SELECT 2` for this driver #12', 'Use SELECT 1; SELECT 2 for this driver #12'],
  ['C21', '@coordinator [done] Use `subtotal - tax` for the receipt #12', 'Use subtotal - tax for the receipt #12'],
  ['C22', '@coordinator [done] Use `s.split(" ")` rather than `s.split("  ")` #12', 'Use s.split(" ") rather than s.split("  ") #12'],
  ['C23', '@coordinator [done] Matched `GET /a/b/x.json?rev=4` exactly #12', 'Matched GET /a/b/x.json?rev=4 exactly #12'],
  ['C24', '@coordinator [done] `[checkpoint]` status unchanged #12', '[checkpoint] status unchanged #12'],

  // S1-S26: Slash-lists, numbers, dates, versions, mail and packages
  ['S1', '@coordinator [done] Verified React/Vue.js compatibility #12', 'Verified React/Vue.js compatibility #12'],
  ['S2', '@coordinator [done] Checked Linux/macOS/Windows support #12', 'Checked Linux/macOS/Windows support #12'],
  ['S3', '@coordinator [done] Verified React/Vue/Node.js compatibility #12', 'Verified React/Vue/Node.js compatibility #12'],
  ['S4', '@coordinator [done] Mapped Java/Kotlin/Scala.js errors #12', 'Mapped Java/Kotlin/Scala.js errors #12'],
  ['S5', '@coordinator [done] Checked client/server/Node.js parity #12', 'Checked client/server/Node.js parity #12'],
  ['S6', '@coordinator [done] Compared HTTP/1.1 versus HTTP/2 #12', 'Compared HTTP/1.1 versus HTTP/2 #12'],
  ['S7', '@coordinator [done] Run P0/P1/below-bar triage #12', 'Run P0/P1/below-bar triage #12'],
  ['S8', '@coordinator [done] Reviewed pass/fail status #12', 'Reviewed pass/fail status #12'],
  ['S9', '@coordinator [done] Rolled back v1.2.3 to v1.2.2 #12', 'Rolled back v1.2.3 to v1.2.2 #12'],
  ['S10', '@coordinator [done] Cut v2.0.0-rc.1 on 2026/12/13 #12', 'Cut v2.0.0-rc.1 on 2026/12/13 #12'],
  ['S11', '@coordinator [done] 2/3 cases passed; 1/3 pending #12', '2/3 cases passed; 1/3 pending #12'],
  ['S12', '@coordinator [done] Latency 1.5 s vs 3.5 s after warmup #12', 'Latency 1.5 s vs 3.5 s after warmup #12'],
  ['S13', '@coordinator [done] 99.99% success at 60 requests/s #12', '99.99% success at 60 requests/s #12'],
  ['S14', '@coordinator [done] Ratio 3:2 at 16/9 width #12', 'Ratio 3:2 at 16/9 width #12'],
  ['S15', '@coordinator [done] Rollover 12/31/2026, 23:59 UTC #12', 'Rollover 12/31/2026, 23:59 UTC #12'],
  ['S16', '@coordinator [done] Mail dev+alerts@example.org after release #12', 'Mail dev+alerts@example.org after release #12'],
  ['S17', '@coordinator [done] qa@example.com approved the change #12', 'qa@example.com approved the change #12'],
  ['S18', '@coordinator [done] @scope/pkg/dist/index.js exports fixed #12', '@scope/pkg/dist/index.js exports fixed #12'],
  ['S19', '@coordinator [done] @hermes/plugin-sdk is unchanged #12', '@hermes/plugin-sdk is unchanged #12'],
  ['S20', '@coordinator [done] Retested @types/node v22.1.0 #12', 'Retested @types/node v22.1.0 #12'],
  ['S21', '@coordinator [done] Copied user@my-host/a/b.py safely #12', 'Copied user@my-host/a/b.py safely #12'],
  ['S22', '@coordinator [done] Checked CI/CD + QA/UAT result #12', 'Checked CI/CD + QA/UAT result #12'],
  ['S23', '@coordinator [done] Parsed 10/12/14.5 ms timings #12', 'Parsed 10/12/14.5 ms timings #12'],
  ['S24', '@coordinator [done] Retested @angular/core/testing/fixture.js #12', 'Retested @angular/core/testing/fixture.js #12'],
  ['S25', '@coordinator [done] Rate 120/240/360 req/s confirmed #12', 'Rate 120/240/360 req/s confirmed #12'],
  ['S26', '@coordinator [done] Verified 2026-12-13T17:30:00Z UTC #12', 'Verified 2026-12-13T17:30:00Z UTC #12'],

  // N1-N14: Non-Latin and multilingual prose
  ['N1', '@coordinator [done] 修正 src/app/验证/路径.py，已通过 🚀 #12', '修正 src/app/验证/路径.py，已通过 🚀 #12'],
  ['N2', '@coordinator [done] Revisão concluída em src/core/parâmetros.ts 🚀 #12', 'Revisão concluída em src/core/parâmetros.ts 🚀 #12'],
  ['N3', '@coordinator [done] تأكدت من نجاح ٣/٤ حالات #12', 'تأكدت من نجاح ٣/٤ حالات #12'],
  ['N4', '@coordinator [done] 日本語の表示を修正：app/api/[id]/route.ts。 #12', '日本語の表示を修正：app/api/[id]/route.ts。 #12'],
  ['N5', '@coordinator [done] Проверено 3/4 задач, жду @reviewer #12', 'Проверено 3/4 задач, жду @reviewer #12'],
  ['N6', '@coordinator [done] 検証完了 src/lib/日本語.ts、テスト成功 #12', '検証完了 src/lib/日本語.ts、テスト成功 #12'],
  ['N7', '@coordinator [done] Δοκιμή σε v1.2.3 έτοιμη #12', 'Δοκιμή σε v1.2.3 έτοιμη #12'],
  ['N8', '@coordinator [done] Revisado: ação pendente em nº 4 #12', 'Revisado: ação pendente em nº 4 #12'],
  ['N9', '@coordinator [done] 修正了src/app/验证/路径.py，已通过 #12', '修正了src/app/验证/路径.py，已通过 #12'],
  ['N10', '@coordinator [done] शेष २/३ परीक्षण सफल #12', 'शेष २/३ परीक्षण सफल #12'],
  ['N11', '@coordinator [done] 未修改src/app/验证/路径.py，检查通过 #12', '未修改src/app/验证/路径.py，检查通过 #12'],
  ['N12', '@coordinator [done] 已删除src/app/验证/路径.py，检查通过 #12', '已删除src/app/验证/路径.py，检查通过 #12'],
  ['N13', '@coordinator [done] 未修改/home/app/config.yaml，测试通过 #12', '未修改/home/app/config.yaml，测试通过 #12'],
  ['N14', '@coordinator [done] 本番の設定は未変更/app/settings.json。 #12', '本番の設定は未変更/app/settings.json。 #12'],

  // H1-H2: Raw-title indentation (cleaned line collapses outer whitespace; hover title tested verbatim in DOM suites)
  ['H1', '    if approved:\n        publish()\n    log_result()  #12', 'if approved: publish() log_result() #12'],
  [
    'H2',
    '    if approved:\n        publish()\n    log_result()  #12\n    # Operator evidence follows the guard. Rechecked the complete release candidate against the manifest.',
    'if approved: publish() log_result() #12 # Operator evidence follows the guard. Rechecked the complete release candidate against the manifest.',
  ],
]

test('cleanPreview satisfies all 176 adversarial openings from t303-review-r1 without any of the 33 meaning changes', () => {
  assert.equal(ADVERSARIAL_OPENINGS.length, 176)
  const seen = new Set()
  const failures = []
  for (const [id, input, expected] of ADVERSARIAL_OPENINGS) {
    assert.equal(seen.has(id), false, `duplicate adversarial ID ${id}`)
    seen.add(id)
    const actual = clean(input)
    if (actual !== expected) {
      failures.push(`${id}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`)
    }
  }
  assert.equal(failures.length, 0, `${failures.length} of 176 adversarial openings mismatched:\n${failures.join('\n')}`)

  // Distinctness guards for previously collapsed pairs (N11 vs N12, C22 delimiters).
  assert.notEqual(
    clean('@coordinator [done] 未修改src/app/验证/路径.py，检查通过 #12'),
    clean('@coordinator [done] 已删除src/app/验证/路径.py，检查通过 #12'),
  )
})

const REVIEW_R2_P1_PROBES = [
  ['R2-1', '`React/Vue/Node.js`', 'React/Vue/Node.js'],
  ['R2-2', '`1/2/Math.PI`', '1/2/Math.PI'],
  ['R2-3', '`https://docs.example.org`/api/v2/users.json', 'https://docs.example.org/api/v2/users.json'],
  ['R2-4', './src/{admin,user}/index.ts', './src/{admin,user}/index.ts'],
  ['R2-5', 'Retry **GET** `/api/v2/export.json`', 'Retry **GET** /api/v2/export.json'],
  ['R2-6', '**.js **untouched** #12', '**.js **untouched** #12'],
  ['R2-7', `**Fix \`a **b** c${'x'.repeat(525)}\` now** #12`, `**Fix a **b** c${'x'.repeat(525)} now** #12`],
]

test('cleanPreview keeps the 7 Round 2 review P1 probes literal without path shortening or opening-bold stripping', () => {
  assert.equal(REVIEW_R2_P1_PROBES.length, 7)
  const failures = []
  for (const [id, input, expected] of REVIEW_R2_P1_PROBES) {
    const actual = clean(input)
    if (actual !== expected) {
      failures.push(`${id}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`)
    }
  }
  assert.equal(failures.length, 0, `${failures.length} of 7 Round 2 P1 probes mismatched:\n${failures.join('\n')}`)
})
