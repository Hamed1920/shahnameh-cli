import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { startStubApi } from '../scripts/stub-api.mjs'

/**
 * Request handling under both providers: a batch, a studio try or a follow-up
 * job belongs to the provider its own request is stamped with, is priced in that
 * provider's unit, and can never be approved in the other. A throwaway project,
 * a fake CLI and the fake API; nothing is generated.
 */

const HERE = path.dirname(fileURLToPath(import.meta.url))
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'fmfd-provider-req-'))
const ROOT = path.join(TMP, 'tst')
const CLI = path.join(TMP, 'fake-cli.cjs')
const CLI_DOWN = path.join(TMP, 'cli-down')

const cfg = {
  defaultImageModel: 'nano_banana_pro', defaultVideoModel: 'seedance_2_5',
  videoDraftResolution: '480p', videoFinalResolution: '1080p', videoDuration: 5, videoSound: true,
  costCeilingCredits: 1000, perJobCostCeilingCredits: 500, costWindowHours: 24,
  api: { perJobCostCeilingUsd: null, costCeilingUsd: null, defaultImageModel: 'grok_image_2_0', defaultVideoModel: 'seedance_2_5' },
}

let lib = {}
let stub
const state = { processedRequests: [], processedJobs: [] }
let n = 0

before(async () => {
  for (const d of ['00_PROJECT/queue', '00_PROJECT/review', '00_PROJECT/registry', '00_PROJECT/sync', '09_OUTPUT/_staging']) {
    fs.mkdirSync(path.join(ROOT, d), { recursive: true })
  }
  fs.writeFileSync(path.join(ROOT, 'project.json'), JSON.stringify({ schema: 1, name: 'Test', slug: 'tst', code: 'TST', description: '', created: '2026-09-26' }))
  fs.writeFileSync(path.join(ROOT, '00_PROJECT/registry/ENTITIES.csv'), 'id,short_id,kind,number,slug,name,family,status,canonical_variant,variant_count,folder,related,flags,description\n'
    + 'TST-PRP-001-STAFF,PRP-001,PRP,001,STAFF,Staff,STAFF,CONCEPT,V01,1,04_PROPS,,,\n')
  fs.writeFileSync(path.join(ROOT, '00_PROJECT/registry/ASSET_MANIFEST.csv'), 'filename,entity_id,variant,take,role,status,folder,source,original_name,added,notes\n')
  fs.copyFileSync(path.join(HERE, 'MODEL_CATALOG.json'), path.join(TMP, '.model-catalog.json'))
  fs.writeFileSync(CLI, [
    "const fs = require('fs')",
    "const [cmd, sub] = process.argv.slice(2)",
    `const down = fs.existsSync(${JSON.stringify(CLI_DOWN)})`,
    "if (cmd === 'auth') { if (down) { process.stderr.write('Error: Not authenticated.'); process.exit(1) } process.stdout.write('tok'); process.exit(0) }",
    "if (cmd === 'workspace') { process.stdout.write('Private'); process.exit(0) }",
    "if (cmd === 'generate' && sub === 'cost') { process.stdout.write(JSON.stringify({ credits: 7 })); process.exit(0) }",
    "process.exit(1)",
  ].join('\n'))
  stub = await startStubApi({ dir: path.join(TMP, 'api') })
  Object.assign(process.env, {
    SHM_ROOT: ROOT, SHM_PROJECTS: TMP, SHM_HIGGSFIELD_JS: CLI, SHM_MACHINE: 'test-a', SHM_GIT_GUARD: 'off',
    SHM_HIGGSFIELD_API_BASE: stub.url, HF_API_KEY: 'test-key-id', HF_API_SECRET: 'test-key-secret',
  })
  lib = {
    project: await import('./lib/project.mjs'),
    requests: await import('./lib/job-requests.mjs'),
  }
  lib.requests.configure(cfg)
})

after(async () => {
  await stub?.close()
  fs.rmSync(TMP, { recursive: true, force: true })
})

const lines = (file) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [])
const results = () => lines(lib.project.P.jobRequestResults)
const queue = () => lines(lib.project.P.queue)

/** Append a request the way the panel does, and let the worker handle it. */
async function send(req) {
  const full = { id: `jr_${String(++n).padStart(4, '0')}`, reviewer: 'hamed', machine: 'test-a', ...req }
  await lib.project.appendJsonl(lib.project.P.jobRequests, full)
  await lib.requests.runJobRequests(state)
  return full
}
const refusal = (req) => results().find((e) => e.reqId === req.id && e.event === 'rejected')?.reason
const submit = (batchId, provider, jobs) => send({ type: 'batch.submit', batchId, jobs, ...(provider && { provider }) })
const row = (extra = {}) => ({ key: 'r1', target: 'PRP-001', prompt: `A staff ${++n}.`, refs: [], params: {}, ...extra })
const price = () => lib.requests.priceBatches(state)
const fold = (batchId) => lib.requests.foldBatch(results(), batchId)

test('a CLI batch reads exactly as before, and its job is stamped cli', async () => {
  await submit('B-CLI', null, [row()])
  await price()
  const priceEvent = results().find((e) => e.batchId === 'B-CLI' && e.event === 'price')
  assert.deepEqual(Object.keys(priceEvent).sort(), ['batchId', 'credits', 'event', 'key', 'ts'])
  assert.equal(priceEvent.credits, 7)
  const priced = results().find((e) => e.batchId === 'B-CLI' && e.event === 'priced')
  assert.equal(priced.total, 7)
  assert.equal('provider' in priced, false)

  const wrongUnit = await send({ type: 'batch.approve', batchId: 'B-CLI', expectedTotal: null, expectedTotalUsd: 7, provider: 'api' })
  assert.match(refusal(wrongUnit), /priced in credits/)
  const moved = await send({ type: 'batch.approve', batchId: 'B-CLI', expectedTotal: 9 })
  assert.match(refusal(moved), /price changed to 7 credits/)
  assert.equal(queue().length, 0)

  // The switch at approval time does not count: the batch was priced on the CLI.
  await send({ type: 'batch.approve', batchId: 'B-CLI', expectedTotal: 7, provider: 'api' })
  const job = queue().at(-1)
  assert.equal(job.provider, 'cli')
  assert.equal(job.model, 'nano_banana_pro')
  assert.equal(results().find((e) => e.batchId === 'B-CLI' && e.event === 'queued').total, 7)
})

test('an API batch is priced in dollars, approved in dollars, and says it will wait without limits', async () => {
  await submit('B-API', 'api', [row(), row({ key: 'r2', model: 'seedance_2_5', stage: 'draft' })])
  await price()
  const events = results().filter((e) => e.batchId === 'B-API')
  const prices = events.filter((e) => e.event === 'price')
  assert.equal(prices.length, 2)
  for (const p of prices) {
    assert.equal(p.provider, 'api')
    assert.equal(p.credits, null)
    assert.ok(p.usd > 0, p.reason)
  }
  const priced = events.find((e) => e.event === 'priced')
  assert.equal(priced.total, null)
  assert.equal(priced.unpriced, 0)
  assert.ok(Math.abs(priced.totalUsd - prices[0].usd - prices[1].usd) < 1e-9)
  assert.equal(fold('B-API').prices.r1, prices[0].usd)

  const inCredits = await send({ type: 'batch.approve', batchId: 'B-API', expectedTotal: priced.totalUsd })
  assert.match(refusal(inCredits), /priced in dollars/)
  const moved = await send({ type: 'batch.approve', batchId: 'B-API', expectedTotal: null, expectedTotalUsd: priced.totalUsd + 1 })
  assert.match(refusal(moved), /price changed to \$/)

  const before = queue().length
  await send({ type: 'batch.approve', batchId: 'B-API', expectedTotal: null, expectedTotalUsd: priced.totalUsd })
  const jobs = queue().slice(before)
  assert.deepEqual(jobs.map((j) => [j.provider, j.model]), [['api', 'grok_image_2_0'], ['api', 'seedance_2_5']])
  const queued = results().find((e) => e.batchId === 'B-API' && e.event === 'queued')
  assert.equal(queued.totalUsd, priced.totalUsd)
  assert.equal(queued.total, null)
  assert.match(queued.ceilingNote, /will wait: set the API spend limits/)
})

test('the ceiling note is in dollars when the limits are set', async () => {
  lib.requests.configure({ ...cfg, api: { ...cfg.api, perJobCostCeilingUsd: 1, costCeilingUsd: 0.001 } })
  try {
    await submit('B-LOW', 'api', [row()])
    await price()
    await send({ type: 'batch.approve', batchId: 'B-LOW', expectedTotal: null, expectedTotalUsd: fold('B-LOW').priced.totalUsd })
    const note = results().find((e) => e.batchId === 'B-LOW' && e.event === 'queued').ceilingNote
    assert.match(note, /^\$.*under api\.costCeilingUsd/)
  } finally {
    lib.requests.configure(cfg)
  }
})

test('a model the API does not offer, and an unknown provider, are refused', async () => {
  const missing = await submit('B-NO', 'api', [row({ model: 'nano_banana_pro' })])
  assert.match(refusal(missing), /not available through the Higgsfield API/)
  const odd = await submit('B-ODD', 'other', [row()])
  assert.match(refusal(odd), /unknown provider 'other'/)
})

test('one provider not ready does not stop the other: batches and studio tries', async () => {
  // cliReady holds a good answer for a minute; look past it.
  const realNow = Date.now
  Date.now = () => realNow() + 120_000
  fs.writeFileSync(CLI_DOWN, '')
  try {
    await submit('B-DOWN', 'cli', [row()])
    await submit('B-UP', 'api', [row()])
    const studio = { type: 'studio.price', proposal: { kind: 'PRP', name: 'Bowl' }, prompt: 'A bowl.', params: {}, refs: [], count: 2 }
    const held = await send({ ...studio, sessionId: 'ss_cli00001', genId: 'gcli1', model: 'nano_banana_pro' })
    const free = await send({ ...studio, sessionId: 'ss_api00001', genId: 'gapi1', model: 'grok_image_2_0', provider: 'api' })
    await price()
    await lib.requests.priceStudioTries(state)
    assert.equal(fold('B-DOWN').status, 'validated')
    assert.match(fold('B-DOWN').message, /not signed in/)
    assert.equal(fold('B-UP').status, 'priced')
    assert.equal(results().some((e) => e.event === 'studio.priced' && e.reqId === held.id), false)
    const priced = results().find((e) => e.event === 'studio.priced' && e.reqId === free.id)
    assert.equal(priced.provider, 'api')
    assert.equal(priced.total, null)
    assert.equal(priced.credits, null)
    assert.ok(Math.abs(priced.totalUsd - priced.usd * 2) < 1e-9)
  } finally {
    fs.rmSync(CLI_DOWN)
    Date.now = realNow
  }
})

test('a studio try is approved in the unit its price request was made in', async () => {
  const priced = results().find((e) => e.event === 'studio.priced' && e.sessionId === 'ss_api00001')
  const approve = { type: 'studio.approve', sessionId: 'ss_api00001', genId: 'gapi1' }
  assert.match(refusal(await send({ ...approve, expectedTotal: 1 })), /priced in dollars/)
  assert.match(refusal(await send({ ...approve, expectedTotal: null, expectedTotalUsd: priced.totalUsd + 1 })), /the price is \$/)
  const before = queue().length
  const ok = await send({ ...approve, expectedTotal: null, expectedTotalUsd: priced.totalUsd })
  assert.deepEqual(queue().slice(before).map((j) => j.provider), ['api', 'api'])
  const queued = results().find((e) => e.event === 'studio.queued' && e.reqId === ok.id)
  assert.equal(queued.totalUsd, priced.totalUsd)
  assert.equal(queued.total, null)

  await lib.requests.priceStudioTries(state)
  const cli = results().find((e) => e.event === 'studio.priced' && e.sessionId === 'ss_cli00001')
  assert.equal(cli.total, 14)
  assert.equal('provider' in cli, false)
  await send({ type: 'studio.approve', sessionId: 'ss_cli00001', genId: 'gcli1', expectedTotal: 14, provider: 'api' })
  assert.equal(queue().at(-1).provider, 'cli')
})

const DONE = { jobId: 'J-DONE', target: 'TST-PRP-001-STAFF', variant: 'V01', model: 'nano_banana_pro', prompt: 'p', basePrompt: 'p', params: {}, refs: [], provider: 'cli' }
const FAILED = { ...DONE, jobId: 'J-FAILED' }

test('retry and regenerate take the provider of the request, and never swap the model', async () => {
  const { P, appendJsonl } = lib.project
  await appendJsonl(P.queue, DONE)
  await appendJsonl(P.queue, FAILED)
  state.processedJobs.push('J-DONE', 'J-FAILED')
  state.failedJobs = { 'J-FAILED': { reason: 'no', at: '2026-09-26T00:00:00Z' } }

  assert.match(refusal(await send({ type: 'regenerate', jobId: 'J-DONE', provider: 'api' })), /not available through the Higgsfield API/)
  assert.match(refusal(await send({ type: 'job.retry', jobId: 'J-FAILED', provider: 'api' })), /not available through the Higgsfield API/)
  await send({ type: 'regenerate', jobId: 'J-DONE', model: 'grok_image_2_0', provider: 'api' })
  assert.equal(queue().at(-1).provider, 'api')
  await send({ type: 'job.retry', jobId: 'J-FAILED' })
  assert.equal(queue().at(-1).provider, 'cli')
  assert.equal(queue().at(-1).retryOf, 'J-FAILED')
})

test('a 1080p sent from an earlier draft carries the provider of the request', async () => {
  const { P, appendJsonl } = lib.project
  await appendJsonl(P.queue, { ...DONE, jobId: 'J-DRAFT', model: 'seedance_2_5', stage: 'draft', draftJobId: undefined })
  state.processedJobs.push('J-DRAFT')
  await send({ type: 'finalize', jobId: 'J-DRAFT', provider: 'api' })
  const final = queue().at(-1)
  assert.deepEqual([final.provider, final.stage, final.params.resolution], ['api', 'final', '1080p'])
})

test('a draft is sent to 4k when asked, and never to another resolution than the one asked for', async () => {
  const { P, appendJsonl } = lib.project
  await appendJsonl(P.queue, { ...DONE, jobId: 'J-DRAFT4K', model: 'seedance_2_5', stage: 'draft', params: { resolution: '480p' } })
  state.processedJobs.push('J-DRAFT4K')
  await send({ type: 'finalize', jobId: 'J-DRAFT4K', provider: 'api', resolution: '4k' })
  assert.deepEqual([queue().at(-1).stage, queue().at(-1).params.resolution], ['final', '4k'])
  const before = queue().length
  assert.match(refusal(await send({ type: 'finalize', jobId: 'J-DRAFT4K', provider: 'api', resolution: '8k', again: true })), /has no 8k/)
  assert.equal(queue().length, before)
})

test('bringing in and importing takes are CLI only', async () => {
  const { P, appendJsonl } = lib.project
  await appendJsonl(P.queue, { ...DONE, jobId: 'J-APIFAIL', provider: 'api', model: 'grok_image_2_0' })
  state.failedJobs['J-APIFAIL'] = { reason: 'no', at: '2026-09-26T00:00:00Z' }
  state.processedJobs.push('J-APIFAIL')
  assert.match(refusal(await send({ type: 'job.adopt', jobId: 'J-APIFAIL', hfJobId: '91b20c35-b0dd-4935-95b4-6bc6f137dece' })), /only with the CLI/)
  assert.match(refusal(await send({ type: 'job.import', provider: 'api', items: [] })), /only with the CLI/)
})

test('an outage is said once per waiting batch and try, and the provider asked once per pass', async () => {
  const http = await import('node:http')
  let calls = 0
  // Every answer carries its own correlation id, as the real API's 5xx do.
  const broken = http.createServer((q, r) => { r.writeHead(503, { 'x-correlation-id': `c${++calls}` }); r.end('{}') })
  await new Promise((r) => broken.listen(0, '127.0.0.1', r))
  process.env.SHM_HIGGSFIELD_API_BASE = `http://127.0.0.1:${broken.address().port}`
  try {
    await submit('B-OUT1', 'api', [row()])
    await submit('B-OUT2', 'api', [row()])
    const studio = await send({ type: 'studio.price', sessionId: 'ss_out00001', genId: 'gout1', model: 'grok_image_2_0', provider: 'api', proposal: { kind: 'PRP', name: 'Cup' }, prompt: 'A cup.', params: {}, refs: [], count: 1 })
    calls = 0
    for (let i = 0; i < 3; i++) await price()
    assert.equal(calls, 3)
    for (let i = 0; i < 3; i++) await lib.requests.priceStudioTries(state)
    for (const batchId of ['B-OUT1', 'B-OUT2']) {
      const errors = results().filter((e) => e.batchId === batchId && e.event === 'error')
      assert.equal(errors.length, 1)
      assert.match(errors[0].reason, /correlation id/)
    }
    assert.equal(results().filter((e) => e.reqId === studio.id && e.event === 'error').length, 1)
  } finally {
    process.env.SHM_HIGGSFIELD_API_BASE = stub.url
    broken.closeAllConnections()
    broken.close()
  }
})

test('Retry is refused while the API submission may already be bought', async () => {
  const { P, appendJsonl } = lib.project
  const api = { ...DONE, provider: 'api', model: 'grok_image_2_0' }
  const why = 'DO NOT RETRY BLINDLY: the Idempotency-Key was already used'
  await appendJsonl(P.queue, { ...api, jobId: 'J-KEPT' })
  await appendJsonl(P.queue, { ...api, jobId: 'J-ELSEWHERE', machine: 'test-b' })
  for (const id of ['J-KEPT', 'J-ELSEWHERE']) {
    state.failedJobs[id] = { reason: why, at: '2026-09-26T00:00:00Z' }
    state.processedJobs.push(id)
  }
  const record = path.join(P.queueDir, 'api', 'J-KEPT.json')
  fs.mkdirSync(path.dirname(record), { recursive: true })
  fs.writeFileSync(record, JSON.stringify({ jobId: 'J-KEPT', key: 'k', endpoint: 'e', body: {}, state: 'submitting' }))
  const before = queue().length
  assert.match(refusal(await send({ type: 'job.retry', jobId: 'J-KEPT', provider: 'api' })), /may already have been bought/)
  assert.match(refusal(await send({ type: 'job.retry', jobId: 'J-ELSEWHERE', provider: 'api' })), /computer that sent it/)
  assert.equal(queue().length, before)
  // Checked in the console and cleared by hand: it may be sent again.
  fs.rmSync(record)
  await send({ type: 'job.retry', jobId: 'J-KEPT', provider: 'api' })
  assert.equal(queue().at(-1).retryOf, 'J-KEPT')
})

test('another spelling of --provider is refused, never taken as cli', async () => {
  const { spawnSync } = await import('node:child_process')
  const before = queue().length
  const batch = path.join(TMP, 'batch.json')
  fs.writeFileSync(batch, JSON.stringify([{ target: 'PRP-001', prompt: 'hi' }]))
  for (const args of [['enqueue.mjs', '--target', 'PRP-001', '--prompt', 'hi', '--provider=api'], ['enqueue-batch.mjs', batch, '--provider=api']]) {
    const run = spawnSync(process.execPath, [path.join(HERE, args[0]), ...args.slice(1)], { encoding: 'utf8', env: process.env })
    assert.equal(run.status, 2, run.stdout + run.stderr)
    assert.match(run.stderr, /Write --provider cli or --provider api/)
  }
  assert.equal(queue().length, before)
})

test('a job with a submission on record cannot be cancelled, even a damaged one', async () => {
  const { P, appendJsonl } = lib.project
  await appendJsonl(P.queue, { ...DONE, jobId: 'J-SENT', provider: 'api', model: 'grok_image_2_0' })
  await appendJsonl(P.queue, { ...DONE, jobId: 'J-NOTSENT', provider: 'api', model: 'grok_image_2_0' })
  fs.mkdirSync(path.join(P.queueDir, 'api'), { recursive: true })
  fs.writeFileSync(path.join(P.queueDir, 'api', 'J-SENT.json'), 'torn')
  assert.match(refusal(await send({ type: 'job.cancel', jobId: 'J-SENT' })), /already sent to the Higgsfield API/)
  await send({ type: 'job.cancel', jobId: 'J-NOTSENT' })
  assert.ok(state.processedJobs.includes('J-NOTSENT'))
  assert.equal(state.processedJobs.includes('J-SENT'), false)
})

test('a job is planned against its own provider; the prompt keeps the canonical tokens', async () => {
  const { planJob } = await import('./lib/plan.mjs')
  const { loadEntities } = lib.project
  const sent = 'A staff like <<<image_1>>>.'
  const job = { jobId: 'J-P', target: 'PRP-001', prompt: sent, sentPrompt: sent, params: {}, refs: [], provider: 'api' }
  const plan = await planJob(job, await loadEntities(), [], { cfg, priceOnly: true })
  assert.equal(plan.skip, undefined, plan.skip)
  assert.equal(plan.model, 'grok_image_2_0')
  assert.equal(plan.provider, 'api')
  assert.ok(plan.entry.api)
  assert.equal(plan.params.prompt, sent)
  const no = await planJob({ ...job, model: 'nano_banana_pro' }, await loadEntities(), [], { cfg, priceOnly: true })
  assert.match(no.skip, /not available through the Higgsfield API/)
  const odd = await planJob({ ...job, provider: 'x' }, await loadEntities(), [], { cfg, priceOnly: true })
  assert.match(odd.skip, /unknown provider/)
})
