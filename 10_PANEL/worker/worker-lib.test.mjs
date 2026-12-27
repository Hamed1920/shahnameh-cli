import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

/**
 * The worker's money-safety rules, against a throwaway project and a fake CLI
 * that refuses to price the way CLI 1.1.26 does with no workspace selected.
 * project.mjs reads SHM_ROOT when it is imported, so everything is imported
 * dynamically once the folder exists.
 */

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'fmfd-worker-'))
const ROOT = path.join(TMP, 'tst')
const CLI = path.join(TMP, 'fake-cli.cjs')

let lib = {}

before(async () => {
  for (const d of ['00_PROJECT/queue', '00_PROJECT/review', '00_PROJECT/registry', '00_PROJECT/sync', '09_OUTPUT/_archive']) {
    fs.mkdirSync(path.join(ROOT, d), { recursive: true })
  }
  fs.writeFileSync(path.join(ROOT, 'project.json'), JSON.stringify({ schema: 1, name: 'Test', slug: 'tst', code: 'TST', description: '', created: '2026-09-26' }))
  fs.writeFileSync(path.join(ROOT, '00_PROJECT/registry/ENTITIES.csv'), 'id,short_id,kind,number,slug,name,family,status,canonical_variant,variant_count,folder,related,flags,description\n')
  fs.writeFileSync(path.join(ROOT, '00_PROJECT/registry/ASSET_MANIFEST.csv'), 'filename,entity_id,variant,take,role,status,folder,source,original_name,added,notes\n')
  fs.writeFileSync(CLI, [
    "const [cmd, sub] = process.argv.slice(2)",
    "if (cmd === 'auth' && sub === 'token') { process.stdout.write('tok'); process.exit(0) }",
    "if (cmd === 'workspace') { process.stdout.write('Private'); process.exit(0) }",
    "process.stderr.write('Error: No workspace selected.\\nHint: Run: hf workspace set <workspace_id>\\n'); process.exit(4)",
  ].join('\n'))
  process.env.SHM_ROOT = ROOT
  process.env.SHM_PROJECTS = TMP
  process.env.SHM_HIGGSFIELD_JS = CLI
  process.env.SHM_MACHINE = 'test-a'
  // The throwaway project is not a git clone; keep the pull-first check from asking anyway.
  process.env.SHM_GIT_GUARD = 'off'
  lib = {
    locks: await import('./lib/locks.mjs'),
    hf: await import('./lib/hf.mjs'),
    spend: await import('./lib/spend.mjs'),
    project: await import('./lib/project.mjs'),
    requests: await import('./lib/job-requests.mjs'),
    promote: await import('./lib/promote.mjs'),
  }
})

after(() => fs.rmSync(TMP, { recursive: true, force: true }))

test('a lock held by a dead pid is reclaimed; one this process holds is kept', async () => {
  const { acquireFileLock, releaseFileLock, readLock } = lib.locks
  const file = path.join(TMP, 'a.lock')
  fs.writeFileSync(file, '999999999 someone\nstarted=1 heartbeat=30\n')
  assert.equal(await acquireFileLock(file), true)
  const held = await readLock(file)
  assert.equal(held.pid, process.pid)
  assert.equal(held.heartbeat, true)
  assert.equal(await acquireFileLock(file), true, 're-entrant for its holder')
  await releaseFileLock(file)
  assert.equal(fs.existsSync(file), false)
})

test('a live pid holds its lock however long since its heartbeat (the machine slept)', async () => {
  const { lockIsStale, readLock } = lib.locks
  const file = path.join(TMP, 'b.lock')
  // Taken a minute ago, then untouched for ten hours of sleep: still held.
  fs.writeFileSync(file, `${process.pid}\nstarted=${Date.now() - 60_000} heartbeat=30\n`)
  const old = new Date(Date.now() - 10 * 3600_000)
  fs.utimesSync(file, old, old)
  assert.equal(lockIsStale(await readLock(file)), false)
  // A second worker must not take it over.
  assert.equal(await lib.locks.acquireFileLock(file), true, 'its own holder keeps it')
  await lib.locks.releaseFileLock(file)
})

test('a lock taken before this boot is stale even when its pid is alive (pid reused)', async () => {
  const { lockIsStale, readLock, bootMs } = lib.locks
  const file = path.join(TMP, 'b2.lock')
  fs.writeFileSync(file, `${process.pid}\nstarted=${bootMs() - 3600_000} heartbeat=30\n`)
  assert.equal(lockIsStale(await readLock(file)), true)
})

test('a lock another live process holds is refused, and holdsLock tells its old holder', async () => {
  const { acquireFileLock, holdsLock } = lib.locks
  const file = path.join(TMP, 'b3.lock')
  // The test runner's parent is alive and is not this process; started now, so not from before the boot.
  fs.writeFileSync(file, `${process.ppid} other-worker\nstarted=${Date.now()} heartbeat=30\n`)
  const old = new Date(Date.now() - 10 * 3600_000)
  fs.utimesSync(file, old, old)
  assert.equal(await acquireFileLock(file), false)
  assert.equal(await holdsLock(file), false)
})

test('the start time comes from the lock, not its mtime (the heartbeat moves the mtime)', async () => {
  const file = path.join(TMP, 'c.lock')
  fs.writeFileSync(file, `${process.pid}\nstarted=1700000000000 heartbeat=30\n`)
  assert.equal((await lib.locks.readLock(file)).startedMs, 1700000000000)
})

test('CLI failures read as something a person can act on', () => {
  const { cliProblem, CLI_MISSING } = lib.hf
  assert.match(cliProblem('Error: No workspace selected.'), /workspace set/)
  assert.match(cliProblem(CLI_MISSING), /npm i -g @higgsfield\/cli/)
  assert.match(cliProblem('Error: 401 Unauthorized'), /auth login/)
  assert.match(cliProblem('Error: Not authenticated.'), /auth login/)
  assert.equal(cliProblem('Error: model foo does not exist\nmore'), 'Error: model foo does not exist')
})

test('a price the CLI refuses comes back null, with the reason', async () => {
  const r = await lib.hf.estimateCost('seedance_2_5', { duration: 5 })
  assert.equal(r.credits, null)
  assert.match(r.error, /workspace/)
})

test('the spend window counts what may have been charged, not what the CLI refused', () => {
  const now = Date.parse('2026-09-26T12:00:00Z')
  const at = '2026-09-26T11:00:00Z'
  const rows = [
    { state: 'GENERATED', cost: '10', ingested: at },
    { state: 'NO_RESULT', cost: '20', ingested: at },
    { state: 'TIMED_OUT', cost: '40', ingested: at },
    { state: 'FAILED', cost: '80', ingested: at },
  ]
  assert.equal(lib.spend.spentInWindow(rows, 24, now), 70)
})

test('an ended batch is not reopened by a late price, and old errors clear', () => {
  const { foldBatch } = lib.requests
  const B = 'B-1'
  const ev = (event, extra = {}) => ({ batchId: B, event, ...extra })
  const discarded = foldBatch([ev('validated', { jobs: [] }), ev('discarded'), ev('price', { key: 'r1', credits: 5 }), ev('priced', { total: 5, unpriced: 0 })], B)
  assert.equal(discarded.status, 'discarded')
  const cleared = foldBatch([ev('validated', { jobs: [] }), ev('error', { reason: 'not signed in' }), ev('priced', { total: 5, unpriced: 0 })], B)
  assert.equal(cleared.status, 'priced')
  assert.equal(cleared.message, null)
  const why = foldBatch([ev('validated', { jobs: [] }), ev('price', { key: 'r1', credits: null, reason: 'no workspace' })], B)
  assert.equal(why.priceErrors.r1, 'no workspace')
})

test('a batch with an unpriced row cannot be approved', async () => {
  const { P, appendJsonl } = lib.project
  const { configure, runJobRequests } = lib.requests
  configure({ costCeilingCredits: 1000, costWindowHours: 24 })
  await appendJsonl(P.jobRequests, { id: 'jr_submit01', type: 'batch.submit', batchId: 'B-2', jobs: [], machine: 'test-a' })
  await appendJsonl(P.jobRequestResults, { batchId: 'B-2', event: 'validated', jobs: [{ key: 'r1', ok: true, target: 'x', jobId: 'J-1' }], newEntities: [] })
  await appendJsonl(P.jobRequestResults, { batchId: 'B-2', event: 'price', key: 'r1', credits: null, reason: 'no workspace' })
  await appendJsonl(P.jobRequestResults, { batchId: 'B-2', event: 'priced', total: 0, unpriced: 1 })
  await appendJsonl(P.jobRequests, { id: 'jr_approve01', type: 'batch.approve', batchId: 'B-2', expectedTotal: 0, machine: 'test-a' })
  const state = { processedRequests: ['jr_submit01'], processedJobs: [] }
  await runJobRequests(state)
  const results = fs.readFileSync(P.jobRequestResults, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
  const refused = results.find((e) => e.reqId === 'jr_approve01' && e.event === 'rejected')
  assert.ok(refused, 'the approve is refused')
  assert.match(refused.reason, /could not be priced/)
  assert.equal(fs.existsSync(P.queue) ? fs.readFileSync(P.queue, 'utf8').trim() : '', '', 'nothing was queued')
})

test('scene numbers already given out stay taken: moved and archived shots count', async () => {
  const { P, appendJsonl, usedShotIds } = lib.project
  await appendJsonl(P.shotMoves, { from: 'TST-EP001-SC001-SH0010', to: 'TST-EP002-SC005-SH0010', files: [] })
  await appendJsonl(path.join(P.archive, 'index.jsonl'), { kind: 'shot', shot: 'TST-EP002-SC007-SH0010', archiveId: 'a1', files: [] })
  const used = await usedShotIds()
  assert.ok(used.includes('TST-EP002-SC005-SH0010'))
  assert.ok(used.includes('TST-EP002-SC007-SH0010'))
})

test('a reference an approved learning names is attached; one that no longer resolves is named in words', async () => {
  const { P, appendJsonl } = lib.project
  // fileURLToPath, not URL.pathname: the latter leaves a space in the folder name as %20.
  const REAL = path.join(path.dirname(fileURLToPath(import.meta.url)), 'MODEL_CATALOG.json')
  fs.copyFileSync(REAL, path.join(TMP, '.model-catalog.json'))
  fs.mkdirSync(path.join(ROOT, '08_REFERENCE'), { recursive: true })
  fs.writeFileSync(path.join(ROOT, '08_REFERENCE', 'TST-REF-001-BOARD_V01_board.png'), 'png')
  fs.writeFileSync(P.entities, 'id,short_id,kind,number,slug,name,family,status,canonical_variant,variant_count,folder,related,flags,description\n'
    + 'TST-REF-001-BOARD,REF-001,REF,001,BOARD,Caste Board,BOARD,CONCEPT,V01,1,08_REFERENCE,,,\n')
  fs.writeFileSync(P.manifest, 'filename,entity_id,variant,take,role,status,folder,source,original_name,added,notes\n'
    + 'TST-REF-001-BOARD_V01_board.png,TST-REF-001-BOARD,V01,T01,BOARD,CONCEPT,08_REFERENCE,upload,board.png,2026-09-26,\n')
  await appendJsonl(P.learnings, { id: 'L-1', status: 'approved', scope: {}, rule: 'Masks as in @REF-001/V01. Castes as in @REF-001/V02.' })
  const { planJob } = await import('./lib/plan.mjs')
  const { loadEntities, readCsv } = lib.project
  const job = { jobId: 'J-T', target: 'TST-REF-001-BOARD', model: 'nano_banana_pro', prompt: 'A board.', params: {}, refs: [] }
  const plan = await planJob(job, await loadEntities(), (await readCsv(P.manifest)).rows, { cfg: { defaultImageModel: 'nano_banana_pro' }, priceOnly: true })
  assert.equal(plan.skip, undefined, plan.skip)
  assert.equal(plan.refPaths.length, 1, 'the learning\'s picture is attached')
  assert.match(plan.prompt, /Masks as in <<<image_1>>>/)
  assert.doesNotMatch(plan.prompt, /@REF-001\/V02/, 'no raw token for a look that is gone')
  assert.match(plan.prompt, /Castes as in REF-001, Caste Board/)
})
test('a final sends its approved draft\'s prompt and images exactly, not a rebuild from today\'s notes and rules', async () => {
  const { P, loadEntities, readCsv } = lib.project
  const { planJob } = await import('./lib/plan.mjs')
  const sent = 'THE TEXT THE DRAFT WAS SENT WITH <<<image_1>>>'
  // The learning in the fixture names @REF-001/V02-ish pictures and the note asks for more; a rebuild would
  // add both. A final that carries the draft's text must not.
  const job = {
    jobId: 'J-F', target: 'TST-REF-001-BOARD', model: 'nano_banana_pro', prompt: 'A different, older prompt.',
    sentPrompt: sent, params: {}, refs: ['@REF-001/V01'], revisionNotes: ['a note written after the draft'],
  }
  const plan = await planJob(job, await loadEntities(), (await readCsv(P.manifest)).rows, { cfg: { defaultImageModel: 'nano_banana_pro' }, priceOnly: true })
  assert.equal(plan.skip, undefined, plan.skip)
  assert.equal(plan.prompt, sent, 'the approved text, character for character')
  assert.deepEqual(plan.sentRefs, ['@REF-001/V01'], 'the images are the draft\'s, with nothing a rule pulled in since')
  assert.equal(plan.refPaths.length, 1)
})

test('a draft is made as a real Higgsfield draft; an untouched approval finishes that very draft', async () => {
  const { P, loadEntities, readCsv } = lib.project
  const { planJob } = await import('./lib/plan.mjs')
  const cfg = { defaultImageModel: 'nano_banana_pro', videoDraftResolution: '480p', videoFinalResolution: '1080p', videoDuration: 15 }
  const base = { target: 'TST-REF-001-BOARD', model: 'seedance_2_5', prompt: 'p', params: { duration: 15 }, refs: [] }
  const run = async (job, c = cfg) =>
    planJob({ jobId: 'J-X', ...base, ...job }, await loadEntities(), (await readCsv(P.manifest)).rows, { cfg: c, priceOnly: true })

  const draft = await run({ stage: 'draft' })
  assert.equal(draft.skip, undefined, draft.skip)
  assert.equal(draft.params.draft, true)
  assert.equal(draft.params.resolution, '480p')
  assert.equal(draft.hfDraft, true)

  // Finishing it: the draft's job id, with draft said explicitly as false (the CLI cannot check the pair otherwise).
  const finish = await run({ stage: 'final', draftJobId: 'hf-123' })
  assert.equal(finish.params.draft, false)
  assert.equal(finish.params.draft_job_id, 'hf-123')
  assert.equal(finish.params.resolution, '1080p')
  assert.equal(finish.hfDraft, false)

  // A final with no draft to finish is generated as before, with neither parameter.
  const fresh = await run({ stage: 'final' })
  assert.equal('draft' in fresh.params, false)
  assert.equal('draft_job_id' in fresh.params, false)

  // Switched off in the config: a plain 480p draft, as it always was.
  const off = await run({ stage: 'draft' }, { ...cfg, useHiggsfieldDrafts: false })
  assert.equal('draft' in off.params, false)
  assert.equal(off.params.resolution, '480p')

  // A model without draft mode is untouched.
  const image = await planJob(
    { jobId: 'J-I', target: 'TST-REF-001-BOARD', model: 'nano_banana_pro', prompt: 'p', params: {}, refs: [] },
    await loadEntities(), (await readCsv(P.manifest)).rows, { cfg, priceOnly: true },
  )
  assert.equal('draft' in image.params, false)
})

test('a take generated on another machine counts as generated, so it can be regenerated from this one', async () => {
  const { P } = lib.project
  const { generatedAnywhere } = lib.requests
  const dir = path.dirname(P.state)
  fs.writeFileSync(path.join(dir, 'state.test-elsewhere.json'), JSON.stringify({ processedJobs: ['J-ELSEWHERE'] }))
  assert.equal(await generatedAnywhere('J-ELSEWHERE', { processedJobs: [] }), true)
  assert.equal(await generatedAnywhere('J-HERE', { processedJobs: ['J-HERE'] }), true)
  assert.equal(await generatedAnywhere('J-NOBODY', { processedJobs: [] }), false)
  fs.rmSync(path.join(dir, 'state.test-elsewhere.json'))
})

test('a worker acts only on its own machine\'s requests; an untagged new one is skipped, never guessed at', async () => {
  const { P, appendJsonl } = lib.project
  const { runJobRequests } = lib.requests
  await appendJsonl(P.jobRequests, { id: 'jr_other01', type: 'models.refresh', machine: 'test-b' })
  await appendJsonl(P.jobRequests, { id: 'jr_old01', type: 'models.refresh' })
  const state = { processedRequests: ['jr_submit01', 'jr_approve01'], processedJobs: [] }
  await runJobRequests(state)
  assert.ok(!state.processedRequests.includes('jr_other01'), 'another machine\'s request is left to that machine')
  assert.ok(state.processedRequests.includes('jr_old01'), 'an untagged one is settled, once')
  const results = fs.readFileSync(P.jobRequestResults, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
  assert.match(results.find((e) => e.reqId === 'jr_old01')?.reason ?? '', /older version of the panel/)
  assert.equal(results.some((e) => e.reqId === 'jr_other01'), false)
})

test('a job queued by a worker carries its machine', async () => {
  const { P, appendJsonl } = lib.project
  await appendJsonl(P.queue, { jobId: 'J-M1', target: 'x' })
  const last = fs.readFileSync(P.queue, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).at(-1)
  assert.equal(last.machine, 'test-a')
})

test('a machine\'s first state starts from the legacy state.json, and is its own file', async () => {
  const { P, readState, writeState, stateStartProblem } = lib.project
  assert.match(path.basename(P.state), /^state\.test-a\.json$/)
  fs.writeFileSync(P.legacyState, JSON.stringify({ processedJobs: ['J-OLD'], processedDecisions: [], spentCredits: 5 }))
  assert.equal(await stateStartProblem(), null)
  const s = await readState()
  assert.deepEqual(s.processedJobs, ['J-OLD'])
  s.processedJobs.push('J-NEW')
  await writeState(s)
  assert.deepEqual(JSON.parse(fs.readFileSync(P.state, 'utf8')).processedJobs, ['J-OLD', 'J-NEW'])
  assert.deepEqual(JSON.parse(fs.readFileSync(P.legacyState, 'utf8')).processedJobs, ['J-OLD'], 'the legacy file is never written')
})

test('the spend ceiling counts this machine\'s rows and legacy ones, not another machine\'s', () => {
  const now = Date.parse('2026-09-26T12:00:00Z')
  const at = '2026-09-26T11:00:00Z'
  const rows = [
    { state: 'GENERATED', cost: '10', ingested: at, machine: 'test-a' },
    { state: 'GENERATED', cost: '20', ingested: at, machine: 'test-b' },
    { state: 'GENERATED', cost: '40', ingested: at },
  ]
  assert.equal(lib.spend.spentInWindow(rows, 24, now, 'test-a'), 50)
})
test('a request is acted on by the machine its batch or studio session belongs to', async () => {
  const { requestOwners } = await import('./lib/machine.mjs')
  const reqs = [
    { id: 's', type: 'batch.submit', batchId: 'B-X', machine: 'test-b' },
    { id: 'p', type: 'studio.price', sessionId: 'ss_x', machine: 'test-b' },
    { id: 'old', type: 'studio.price', sessionId: 'ss_old' },
  ]
  const owner = requestOwners(reqs)
  assert.equal(owner({ type: 'batch.approve', batchId: 'B-X', machine: 'test-a' }), 'other', 'approving B\'s batch on A is B\'s to do')
  assert.equal(owner({ type: 'studio.approve', sessionId: 'ss_x', machine: 'test-a' }), 'other')
  assert.equal(owner({ type: 'studio.close', sessionId: 'ss_old', machine: 'test-a' }), 'mine', 'an old session can be ended by whoever asks')
  assert.equal(owner({ type: 'studio.price', sessionId: 'ss_old', machine: 'test-a' }), 'old')
})
test('a discarded take is set aside in _discarded, never in _rejected where /learn reads', async () => {
  const cand = '09_OUTPUT/_staging/job-disc/T01.mp4'
  fs.mkdirSync(path.join(ROOT, path.dirname(cand)), { recursive: true })
  fs.writeFileSync(path.join(ROOT, cand), 'video')
  const to = await lib.promote.discard({ id: 'rev_d1', candidate: cand, hfJobId: 'hf-disc', verdict: 'discarded' })
  assert.equal(to, '09_OUTPUT/_discarded/hf-disc/T01.mp4')
  assert.equal(fs.readFileSync(path.join(ROOT, to), 'utf8'), 'video')
  assert.ok(!fs.existsSync(path.join(ROOT, cand)), 'out of staging')
  assert.ok(!fs.existsSync(path.join(ROOT, '09_OUTPUT/_rejected/index.jsonl')), 'not a denial')
})

test('a failed generation is retried once, as queued, on the machine that asked; Remove settles with nothing queued', async () => {
  const { P, appendJsonl } = lib.project
  const { runJobRequests } = lib.requests
  await appendJsonl(P.queue, { jobId: 'J-FAIL', parentJobId: null, attempt: 1, stage: 'draft', target: 'TST-PRP-001-FLAG', variant: 'V01', model: 'm', prompt: 'p', basePrompt: 'p', params: { resolution: '480p' }, refs: ['@PRP-001'], machine: 'other-mac' })
  await appendJsonl(P.queue, { jobId: 'J-OK', parentJobId: null, attempt: 1, stage: null, target: 'TST-PRP-001-FLAG', variant: 'V01', model: 'm', prompt: 'p', params: {}, refs: [], machine: 'test-a' })
  await appendJsonl(P.jobRequests, { id: 'jr_retry1', type: 'job.retry', jobId: 'J-FAIL', machine: 'test-a' })
  await appendJsonl(P.jobRequests, { id: 'jr_retry2', type: 'job.retry', jobId: 'J-FAIL', machine: 'test-a' })
  await appendJsonl(P.jobRequests, { id: 'jr_retry3', type: 'job.retry', jobId: 'J-OK', machine: 'test-a' })
  await appendJsonl(P.jobRequests, { id: 'jr_dismiss1', type: 'job.dismiss', jobId: 'J-FAIL', machine: 'test-a' })
  const state = { processedRequests: [], processedJobs: ['J-FAIL', 'J-OK'], failedJobs: { 'J-FAIL': { reason: 'no response', at: '2026-09-27T20:00:00Z' } } }
  await runJobRequests(state)

  const queue = fs.readFileSync(P.queue, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
  const again = queue.filter((q) => q.retryOf === 'J-FAIL')
  assert.equal(again.length, 1, 'queued once')
  assert.equal(again[0].parentJobId, 'J-FAIL')
  assert.equal(again[0].attempt, 1, 'the same attempt: the failed one made nothing')
  assert.deepEqual([again[0].prompt, again[0].stage, again[0].params.resolution, again[0].refs[0]], ['p', 'draft', '480p', '@PRP-001'])
  assert.equal(again[0].machine, 'test-a', 'generated by the machine that asked')
  assert.ok(!queue.some((q) => q.retryOf === 'J-OK'), 'a job that did not fail is not retried')

  const results = fs.readFileSync(P.jobRequestResults, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
  assert.match(results.find((e) => e.reqId === 'jr_retry2' && e.event === 'rejected').reason, /already retried/)
  assert.match(results.find((e) => e.reqId === 'jr_retry3' && e.event === 'rejected').reason, /did not fail/)
  assert.ok(state.processedRequests.includes('jr_dismiss1'), 'Remove is settled, not retried as unknown')
})

test('a take Higgsfield made for a failed job is adopted only for a failure, a real id, and never twice', async () => {
  const { P, appendJsonl } = lib.project
  const { runJobRequests } = lib.requests
  await appendJsonl(P.jobRequests, { id: 'jr_adopt_ok_job', type: 'job.adopt', jobId: 'J-OK', hfJobId: '91b20c35-b0dd-4935-95b4-6bc6f137dece', machine: 'test-a' })
  await appendJsonl(P.jobRequests, { id: 'jr_adopt_bad_id', type: 'job.adopt', jobId: 'J-FAIL', hfJobId: 'not an id', machine: 'test-a' })
  await appendJsonl(P.jobRequests, { id: 'jr_adopt_unknown', type: 'job.adopt', jobId: 'J-FAIL', hfJobId: '91b20c35-b0dd-4935-95b4-6bc6f137dece', machine: 'test-a' })
  const state = { processedRequests: [], processedJobs: ['J-FAIL', 'J-OK'], failedJobs: { 'J-FAIL': { reason: '503', at: '2026-09-28T12:00:03Z' } } }
  await runJobRequests(state)
  const results = fs.readFileSync(P.jobRequestResults, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
  const why = (id) => results.find((e) => e.reqId === id && e.event === 'rejected')?.reason ?? ''
  assert.match(why('jr_adopt_ok_job'), /did not fail/)
  assert.match(why('jr_adopt_bad_id'), /not a Higgsfield job id/)
  // The fake CLI knows no jobs: refused, and nothing queued.
  assert.match(why('jr_adopt_unknown'), /does not know job/)
  const queue = fs.readFileSync(P.queue, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
  assert.ok(!queue.some((q) => q.adoptHfJobId), 'nothing adopted')
})

test('a queued job is cancelled only while it waits: never once it ran or is running', async () => {
  const { P, appendJsonl } = lib.project
  const { runJobRequests, configureRunning } = lib.requests
  for (const id of ['J-WAIT', 'J-RAN', 'J-RUNNING']) await appendJsonl(P.queue, { jobId: id, target: 'SHM-EP001-SC001-SH0010', machine: 'test-a' })
  await appendJsonl(P.jobRequests, { id: 'jr_cancel_wait', type: 'job.cancel', jobId: 'J-WAIT', reason: 'sent twice', machine: 'test-a' })
  await appendJsonl(P.jobRequests, { id: 'jr_cancel_ran', type: 'job.cancel', jobId: 'J-RAN', machine: 'test-a' })
  await appendJsonl(P.jobRequests, { id: 'jr_cancel_running', type: 'job.cancel', jobId: 'J-RUNNING', machine: 'test-a' })
  await appendJsonl(P.jobRequests, { id: 'jr_cancel_none', type: 'job.cancel', jobId: 'J-NOWHERE', machine: 'test-a' })
  configureRunning((id) => id === 'J-RUNNING')
  const state = { processedRequests: [], processedJobs: ['J-RAN'], failedJobs: {} }
  try { await runJobRequests(state) } finally { configureRunning(() => false) }
  const results = fs.readFileSync(P.jobRequestResults, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
  const why = (id) => results.find((e) => e.reqId === id && e.event === 'rejected')?.reason ?? ''
  assert.ok(state.processedJobs.includes('J-WAIT'), 'the waiting job is settled')
  assert.match(state.failedJobs['J-WAIT'].reason, /cancelled before it ran: sent twice/)
  assert.match(why('jr_cancel_ran'), /already run/)
  assert.match(why('jr_cancel_running'), /generating now/)
  assert.ok(!state.processedJobs.includes('J-RUNNING'))
  assert.match(why('jr_cancel_none'), /not in the queue/)
})

test('a discarded take is put back on Review, once, and only from _discarded', async () => {
  const { P } = lib.project
  const { reopen, FilingError } = lib.promote
  const hf = 'aaaabbbb-cccc-dddd-eeee-ffff00001111'
  fs.mkdirSync(path.join(P.discarded, hf), { recursive: true })
  fs.mkdirSync(path.join(P.staging, hf), { recursive: true })
  fs.writeFileSync(path.join(P.discarded, hf, 'T01.mp4'), 'video')
  const decision = { id: 'rev_re', verdict: 'reopened', hfJobId: hf, candidate: `09_OUTPUT/_staging/${hf}/T01.mp4` }
  await reopen(decision)
  assert.equal(fs.readFileSync(path.join(P.staging, hf, 'T01.mp4'), 'utf8'), 'video')
  assert.equal(fs.existsSync(path.join(P.discarded, hf, 'T01.mp4')), false)
  await reopen(decision) // the same reopen twice: already back, no error
  await assert.rejects(() => reopen({ ...decision, hfJobId: 'nope', candidate: '09_OUTPUT/_staging/nope/T01.mp4' }), FilingError)
})

test('a denied take is put back on Review from _rejected, and its index line stays', async () => {
  const { P } = lib.project
  const { reopen } = lib.promote
  const hf = 'ddddeeee-cccc-dddd-eeee-ffff00002222'
  fs.mkdirSync(path.join(P.rejected, hf), { recursive: true })
  fs.writeFileSync(path.join(P.rejected, hf, 'T01.mp4'), 'denied video')
  fs.writeFileSync(path.join(P.rejected, 'index.jsonl'), '{"id":"rev_x"}\n')
  await reopen({ id: 'rev_re2', verdict: 'reopened', hfJobId: hf, candidate: `09_OUTPUT/_staging/${hf}/T01.mp4` })
  assert.equal(fs.readFileSync(path.join(P.staging, hf, 'T01.mp4'), 'utf8'), 'denied video')
  assert.equal(fs.existsSync(path.join(P.rejected, hf, 'T01.mp4')), false)
  assert.equal(fs.readFileSync(path.join(P.rejected, 'index.jsonl'), 'utf8'), '{"id":"rev_x"}\n')
})

test('a voice (VOX) takes a recording and nothing else takes one', async () => {
  const { P } = lib.project
  const { checkUploads, FilingError } = lib.promote
  const dir = path.join(P.uploads, 'op_vox')
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'u1.mp3'), 'ID3')
  fs.writeFileSync(path.join(dir, 'u2.png'), 'png')
  const up = (id, ext, extra) => ({ id, file: `09_OUTPUT/_uploads/op_vox/${id}.${ext}`, role: 'HERO', descriptor: 'two beyt', ...extra })
  const plan = await checkUploads([up('u1', 'mp3', { mode: 'new', kind: 'VOX', name: 'Singer Voice', description: 'A voice' })])
  assert.match(plan[0], /new VOX 'SINGER-VOICE'/)
  await assert.rejects(() => checkUploads([up('u2', 'png', { mode: 'new', kind: 'VOX', name: 'Other Voice', description: 'x' })]), FilingError)
  await assert.rejects(() => checkUploads([up('u1', 'mp3', { mode: 'new', kind: 'CHR', name: 'Singer', description: 'x' })]), /only be filed under a voice/)
})

test('lengths other than 5/10/15 reach the CLI as written', () => {
  assert.deepEqual(lib.hf.paramsToArgs({ duration: 7 }), ['--duration', '7'])
  assert.deepEqual(lib.hf.paramsToArgs({ duration: 30 }), ['--duration', '30'])
})

test('a regenerate that replaces the prompt drops the old notes; one that keeps it carries them', () => {
  const { regenerateNotes } = lib.requests
  const src = { basePrompt: 'Old prompt', prompt: 'Old prompt', revisionNotes: ['darker'] }
  assert.deepEqual(regenerateNotes(src, 'Old prompt', 'less fog'), ['darker', 'less fog'])
  assert.deepEqual(regenerateNotes(src, 'Old prompt', ''), ['darker'])
  assert.deepEqual(regenerateNotes(src, 'A whole new prompt', 'less fog'), ['less fog'])
  assert.deepEqual(regenerateNotes(src, 'A whole new prompt', ''), [])
})

test('finishesDraft: the tick decides; a note does not, changed refs/uploads/sound do', async () => {
  const { finishesDraft } = await import('./lib/model-schema.mjs')
  const entry = { params: [{ name: 'draft' }, { name: 'draft_job_id' }] }
  const cfg = { useHiggsfieldDrafts: true }
  const sidecar = {
    model: 'seedance_2_5', prompt: 'the prompt', hfDraft: true, hfJobId: 'hf-1',
    refs: ['@CHR-001/V01'], sentRefs: ['@CHR-001/V01'], params: { generate_audio: true },
  }
  const go = (decision, over = {}) => finishesDraft({ decision: { verdict: 'accepted', ...decision }, sidecar: { ...sidecar, ...over }, refs: sidecar.refs, entry, cfg })
  assert.equal(go({}).convert, true)
  assert.equal(go({ notes: 'lovely, but watch the fog', notesEn: 'lovely' }).convert, true, 'a note is a remark')
  assert.equal(go({ convert: false }).convert, false)
  assert.equal(finishesDraft({ decision: {}, sidecar, refs: ['@CHR-002/V01'], entry, cfg }).convert, false, 'changed refs')
  assert.equal(go({ uploads: [{ id: 'u1' }] }).convert, false, 'an added upload')
  assert.equal(go({ sound: false }).convert, false, 'changed sound')
  assert.equal(go({ sound: true }).convert, true, 'sound as it was')
  assert.equal(go({}, { hfDraft: undefined }).convert, false, 'a draft not made as a Higgsfield draft')
  assert.equal(go({}, { hfJobId: '' }).convert, false)
  assert.equal(go({}, { sentRefs: undefined }).convert, false)
  assert.equal(go({}, { hfDraft: true }).reuse, true)
})

test('buildFinalJob: finishes the draft itself, or repeats its exact prompt; always 1080p, same shot', async () => {
  const { buildFinalJob } = await import('./lib/final-job.mjs')
  const entry = { params: [{ name: 'draft' }, { name: 'draft_job_id' }] }
  const sidecar = {
    jobId: 'J-1', model: 'seedance_2_5', stage: 'draft', target: 'SC001-SH0010', variant: 'V01', attempt: 2,
    prompt: 'sent text', basePrompt: 'base text', hfDraft: true, hfJobId: 'hf-1',
    refs: ['@CHR-001/V01'], sentRefs: ['@CHR-001/V01', '@LOC-001/V01'], params: { generate_audio: true, resolution: '480p' },
  }
  const go = (over = {}, cfg = { useHiggsfieldDrafts: true }) => buildFinalJob({
    jobId: 'J-2', decision: {}, sidecar: { ...sidecar, ...over }, refs: sidecar.refs, entry, cfg,
    params: { ...sidecar.params }, finalRes: '1080p', target: 'SC001-SH0010', enqueuedBy: 'panel:finalize',
  })
  const a = go()
  assert.equal(a.convert, true)
  assert.equal(a.record.draftJobId, 'hf-1')
  assert.equal(a.record.stage, 'final')
  assert.equal(a.record.parentJobId, 'J-1')
  assert.equal(a.record.params.resolution, '1080p')
  assert.equal(a.record.sentPrompt, 'sent text')
  assert.deepEqual(a.record.refs, ['@CHR-001/V01', '@LOC-001/V01'])
  assert.equal(a.record.enqueuedBy, 'panel:finalize')
  const b = go({}, { useHiggsfieldDrafts: false })
  assert.equal(b.convert, false)
  assert.equal(b.record.draftJobId, undefined)
  assert.equal(b.record.sentPrompt, 'sent text', 'a new generation with the exact prompt')
  const c = go({ sentRefs: undefined })
  assert.equal(c.reuse, false)
  assert.equal(c.record.prompt, 'base text', 'older take: rebuilt from the base prompt')
})

test('finalizeProblem: only a draft with no final yet', async () => {
  const { finalizeProblem } = await import('./lib/job-requests.mjs')
  const src = { jobId: 'J-1', stage: 'draft' }
  const sidecar = { stage: 'draft' }
  assert.equal(finalizeProblem({ src, sidecar, queue: [src] }), null)
  assert.match(finalizeProblem({ src: { ...src, stage: 'final' }, sidecar: { stage: 'final' }, queue: [] }), /only a draft/)
  assert.equal(finalizeProblem({ src, sidecar, queue: [src, { jobId: 'J-9', parentJobId: 'J-1', stage: 'final' }] }), null, 'a second 1080p is allowed')
  assert.match(finalizeProblem({ src: undefined, sidecar, queue: [] }), /not in the queue/)
  // A revision of the draft is not its final.
  assert.equal(finalizeProblem({ src, sidecar, queue: [src, { jobId: 'J-8', parentJobId: 'J-1', stage: 'draft' }] }), null)
})

test('sidecarFromQueue: a draft with no staging record is generated again, never finished', async () => {
  const { sidecarFromQueue } = await import('./lib/job-requests.mjs')
  const { buildFinalJob } = await import('./lib/final-job.mjs')
  const src = { jobId: 'J-1', stage: 'draft', model: 'seedance_2_5', target: 'SC001-SH0010', variant: 'V01', prompt: 'p', basePrompt: 'bp', refs: ['@CHR-001/V01'], params: { duration: 10 } }
  const sc = sidecarFromQueue(src)
  const r = buildFinalJob({ jobId: 'J-2', decision: {}, sidecar: sc, refs: sc.refs, entry: { params: [{ name: 'draft' }, { name: 'draft_job_id' }] }, cfg: { useHiggsfieldDrafts: true }, params: sc.params, finalRes: '1080p', target: 'SC001-SH0010', enqueuedBy: 'panel:finalize' })
  assert.equal(r.convert, false)
  assert.equal(r.record.draftJobId, undefined)
  assert.equal(r.record.prompt, 'bp')
  assert.deepEqual(r.record.refs, ['@CHR-001/V01'])
  assert.equal(r.record.params.resolution, '1080p')
})

test('shouldQueueFinal: noFinal queues nothing; convert:false still queues a final from scratch', async () => {
  const { shouldQueueFinal } = await import('./lib/final-job.mjs')
  assert.equal(shouldQueueFinal({ verdict: 'accepted' }), true)
  assert.equal(shouldQueueFinal({ verdict: 'accepted', convert: false }), true)
  assert.equal(shouldQueueFinal({ verdict: 'accepted', noFinal: true }), false)
})

test('finalize: a draft can be sent again; later 1080ps are new generations, versions count, a pending one needs a confirm', async () => {
  const { buildFinalJob } = await import('./lib/final-job.mjs')
  const { finalsOf, finalizeProblem } = await import('./lib/job-requests.mjs')
  const entry = { params: [{ name: 'draft' }, { name: 'draft_job_id' }] }
  const sidecar = {
    jobId: 'J-1', model: 'seedance_2_5', stage: 'draft', target: 'SC001-SH0010', variant: 'V01', prompt: 'sent', basePrompt: 'base',
    hfDraft: true, hfJobId: 'hf-1', refs: ['@CHR-001/V01'], sentRefs: ['@CHR-001/V01'], params: {},
  }
  const make = (made) => buildFinalJob({
    jobId: 'J-2', decision: {}, sidecar, refs: sidecar.refs, entry, cfg: { useHiggsfieldDrafts: true }, params: {}, finalRes: '1080p',
    target: 'SC001-SH0010', enqueuedBy: 'panel:finalize', version: made + 1, fromAttempt: 6, noConvert: made > 0,
  })
  const first = make(0)
  assert.equal(first.record.draftJobId, 'hf-1')
  assert.equal(first.record.finalVersion, 1)
  assert.equal(first.record.fromAttempt, 6)
  const second = make(1)
  assert.equal(second.record.draftJobId, undefined, 'a draft is finished once')
  assert.equal(second.record.sentPrompt, 'sent', 'the exact prompt again')
  assert.deepEqual(second.record.refs, ['@CHR-001/V01'])
  assert.equal(second.record.finalVersion, 2)
  assert.equal(second.record.params.resolution, '1080p')

  const queue = [
    { jobId: 'J-1', stage: 'draft' },
    { jobId: 'F-1', parentJobId: 'J-1', stage: 'final', enqueuedAt: '2026-01-01', draftJobId: 'hf-1' },
    { jobId: 'F-2', parentJobId: 'J-1', stage: 'final', enqueuedAt: '2026-01-02' },
    { jobId: 'X-1', parentJobId: 'J-1', stage: 'draft' },
  ]
  const done = async (id) => id === 'F-1'
  const have = await finalsOf(queue, 'J-1', done)
  assert.equal(have.made, 2)
  assert.equal(have.pending, true, 'F-2 has not generated')
  assert.equal(have.finishedItself, true)
  assert.equal((await finalsOf(queue, 'J-1', async () => true)).pending, false)
  assert.equal((await finalsOf([], 'J-1', done)).made, 0)
  // Refusals unchanged
  assert.equal(finalizeProblem({ src: queue[0], sidecar }), null, 'a draft that already has finals is still allowed')
  assert.match(finalizeProblem({ src: undefined, sidecar }), /not in the queue/)
  assert.match(finalizeProblem({ src: { stage: 'final' }, sidecar: { stage: 'final' } }), /only a draft/)
})
