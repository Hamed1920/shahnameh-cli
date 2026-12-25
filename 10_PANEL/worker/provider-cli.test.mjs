import { test, before, after, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

/**
 * The CLI provider against a fake CLI: the argv it sends must be what worker.mjs
 * sent before the adapter existed, and every way a CLI call can end must map to
 * the decision the worker used to take. The fake answers from answers.json and
 * records each argv it was given.
 */

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'fmfd-cli-provider-'))
const FAKE = path.join(TMP, 'fake-cli.cjs')
const ANSWERS = path.join(TMP, 'answers.json')
const CALLS = path.join(TMP, 'calls.jsonl')

const cfg = { waitTimeout: '25m', waitInterval: '5s' }
const HF_ID = '3f2b1c9a-1111-4222-8333-444455556666'

let cli, mod, paramsToArgs

/** Answers keyed by "cmd sub": { code, out (object or string), err, hang }. */
const answer = (answers) => fs.writeFileSync(ANSWERS, JSON.stringify(answers))
const calls = () => (fs.existsSync(CALLS) ? fs.readFileSync(CALLS, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [])

before(async () => {
  fs.writeFileSync(FAKE, `
const fs = require('fs')
const args = process.argv.slice(2)
fs.appendFileSync(${JSON.stringify(CALLS)}, JSON.stringify(args) + '\\n')
const a = JSON.parse(fs.readFileSync(${JSON.stringify(ANSWERS)}, 'utf8'))[args.slice(0, 2).join(' ')]
if (!a) { process.stderr.write('fake: unhandled ' + args.join(' ')); process.exit(1) }
if (a.err) process.stderr.write(a.err)
if (a.out !== undefined) process.stdout.write(typeof a.out === 'string' ? a.out : JSON.stringify(a.out))
if (a.hang) setTimeout(() => {}, 60000)
else process.exitCode = a.code || 0
`)
  process.env.SHM_HIGGSFIELD_JS = FAKE
  mod = await import('./lib/providers/cli.mjs')
  cli = mod.cli
  ;({ paramsToArgs } = await import('./lib/hf.mjs'))
})

after(() => fs.rmSync(TMP, { recursive: true, force: true }))
beforeEach(() => fs.rmSync(CALLS, { force: true }))

const VIDEO = {
  model: 'seedance_2_5',
  params: {
    prompt: 'A rider at dusk <<<image_1>>> & "Rostam" | <<<image_11>>>\nsecond line',
    image_references: Array.from({ length: 11 }, (_, i) => path.join(TMP, `ref ${i + 1}.png`)),
    aspect_ratio: '16:9', duration: 15, resolution: '480p', generate_audio: false, draft: true,
  },
}
const FINAL = { model: 'seedance_2_5', params: { prompt: 'same', draft_job_id: HF_ID, resolution: '1080p', generate_audio: true, mode: null, seed: '' } }
const IMAGE = { model: 'nano_banana_pro', params: { prompt: 'a staff', image_references: ['a.png'], aspect_ratio: '1:1', resolution: '2k' } }

test('create sends the argv the worker has always sent', async () => {
  for (const { model, params } of [VIDEO, FINAL, IMAGE]) {
    fs.rmSync(CALLS, { force: true })
    answer({ 'generate create': { out: [{ id: HF_ID, status: 'completed', result_url: 'https://x/a.mp4' }] } })
    await cli.create({ jobId: 'J-1', model, params, cfg })
    const today = ['generate', 'create', model, ...paramsToArgs(params), '--wait', '--wait-timeout', '25m', '--wait-interval', '5s']
    assert.deepEqual(mod.createArgs(model, params, cfg), today)
    assert.deepEqual(calls(), [[...today, '--json']])
  }
  // Spot-check the shape itself, so a change in paramsToArgs shows up here too.
  const a = mod.createArgs(VIDEO.model, VIDEO.params, cfg)
  assert.equal(a.filter((x) => x === '--image-references').length, 11)
  assert.equal(a[a.indexOf('--generate-audio') + 1], 'false')
  assert.equal(a[a.indexOf('--draft') + 1], 'true')
})

test('completed: the deliverable, not the thumbnail or the echoed inputs', async () => {
  const out = [{ id: HF_ID, status: 'completed', result_url: 'https://x/a.mp4', min_result_url: 'https://x/t.webp', params: { image_references: ['https://x/in.png'] } }]
  answer({ 'generate create': { out } })
  const r = await cli.create({ model: IMAGE.model, params: IMAGE.params, cfg })
  assert.equal(r.outcome, 'completed')
  assert.equal(r.id, HF_ID)
  assert.deepEqual(r.urls, ['https://x/a.mp4'])
  assert.equal(r.reason, null)
  assert.deepEqual(r.raw, out)
  assert.equal(r.exitCode, 0)
})

test('no_result carries the status, and falls back to a local id', async () => {
  answer({ 'generate create': { out: [{ id: HF_ID, status: 'nsfw' }] } })
  const a = await cli.create({ model: 'm', params: {}, cfg })
  assert.equal(a.outcome, 'no_result')
  assert.equal(a.id, HF_ID)
  assert.equal(a.status, 'nsfw')
  assert.equal(a.reason, 'Higgsfield returned no file (status: nsfw)')

  answer({ 'generate create': { out: 'no json here' } })
  const b = await cli.create({ model: 'm', params: {}, cfg })
  assert.equal(b.outcome, 'no_result')
  assert.match(b.id, /^local_[0-9a-z]+$/)
  assert.equal(b.status, null)
  assert.equal(b.reason, 'Higgsfield returned no file')
  assert.equal(b.raw, 'no json here', 'what goes into raw-response.json')
})

test('at_limit only when no job id came back', async () => {
  for (const err of ['Error: too many requests', 'HTTP 429', 'concurrent limit reached']) {
    answer({ 'generate create': { code: 1, err } })
    const r = await cli.create({ model: 'm', params: {}, cfg })
    assert.equal(r.outcome, 'at_limit', err)
    assert.equal(r.id, null)
    assert.equal(r.reason, mod.AT_LIMIT_REASON)
    assert.equal(r.stderr, err)
  }
  // The same words with a job made: that is a failure with an id, so it is not sent again.
  answer({ 'generate create': { code: 1, err: 'rate limit', out: { id: HF_ID } } })
  const r = await cli.create({ model: 'm', params: {}, cfg })
  assert.equal(r.outcome, 'failed')
  assert.equal(r.id, HF_ID)
})

test('timed_out, from the CLI or from the worker killing it', async () => {
  answer({ 'generate create': { code: 1, err: 'Error: timed out waiting for job', out: { id: HF_ID } } })
  const a = await cli.create({ model: 'm', params: {}, cfg })
  assert.equal(a.outcome, 'timed_out')
  assert.equal(a.id, HF_ID)
  assert.equal(a.reason, 'Higgsfield did not finish within 25m; it may still complete and be charged')

  answer({ 'generate create': { hang: true } })
  const b = await cli.create({ model: 'm', params: {}, cfg, killMs: 1500 })
  assert.equal(b.outcome, 'timed_out')
  assert.equal(b.id, null)
  assert.equal(b.exitCode, -1)
  assert.match(b.stderr, /\[worker\] timed out/)
})

test('failed reads the reason through cliProblem', async () => {
  answer({ 'generate create': { code: 4, err: 'Error: No workspace selected.' } })
  const a = await cli.create({ model: 'm', params: {}, cfg })
  assert.equal(a.outcome, 'failed')
  assert.equal(a.id, null)
  assert.equal(a.exitCode, 4)
  assert.match(a.reason, /workspace set/)

  answer({ 'generate create': { code: 1, out: 'Error: bad prompt\nmore' } })
  const b = await cli.create({ model: 'm', params: {}, cfg })
  assert.equal(b.reason, 'Error: bad prompt')
})

test('fetchById: a finished job is read, a running one is waited for', async () => {
  answer({ 'generate get': { out: { id: HF_ID, status: 'completed', result_url: 'https://x/a.png' } } })
  const done = await cli.fetchById(HF_ID, { cfg })
  assert.equal(done.outcome, 'completed')
  assert.deepEqual(calls(), [['generate', 'get', HF_ID, '--json']])

  fs.rmSync(CALLS, { force: true })
  answer({
    'generate get': { out: { id: HF_ID, status: 'in_progress' } },
    'generate wait': { out: { id: HF_ID, status: 'completed', result_url: 'https://x/a.png' } },
  })
  const waited = await cli.fetchById(HF_ID, { cfg })
  assert.equal(waited.outcome, 'completed')
  assert.deepEqual(calls()[1], ['generate', 'wait', HF_ID, '--timeout', '25m', '--interval', '5s', '--json'])
})

test('fetchById: ended badly or unreadable is never at_limit and is not waited for', async () => {
  answer({ 'generate get': { out: { id: HF_ID, status: 'canceled' } } })
  const a = await cli.fetchById(HF_ID, { cfg })
  assert.equal(a.outcome, 'no_result')
  assert.equal(a.status, 'canceled')
  assert.equal(calls().length, 1)

  answer({ 'generate get': { code: 1, err: '429 too many requests' } })
  const b = await cli.fetchById(HF_ID, { cfg })
  assert.equal(b.outcome, 'failed')
  assert.equal(b.id, null, 'the ledger row takes only an id the CLI answered with')
  assert.equal(calls().length, 2)
})

test('estimate answers in credits, or says why it cannot', async () => {
  answer({ 'generate cost': { out: { credits: 37.5 } } })
  const a = await cli.estimate('seedance_2_5', { duration: 5 }, { entry: {} })
  assert.deepEqual(a.amount, { unit: 'credits', value: 37.5 })
  assert.equal(a.error, null)
  assert.deepEqual(calls(), [['generate', 'cost', 'seedance_2_5', '--duration', '5', '--json']])

  answer({ 'generate cost': { code: 4, err: 'Error: No workspace selected.' } })
  const b = await cli.estimate('seedance_2_5', {})
  assert.equal(b.amount, null)
  assert.match(b.error, /workspace/)
})

test('findLanded: same model and prompt, recent, not already in the ledger', async () => {
  const since = Date.parse('2026-12-25T10:00:00Z')
  const job = (id, extra) => ({ id, job_type: 'm', created_at: '2026-12-25T10:00:05Z', params: { prompt: ' go ' }, ...extra })
  answer({ 'generate list': { out: { items: [
    job('known'), job('other-model', { job_type: 'n' }), job('old', { created_at: '2026-12-25T09:00:00Z' }),
    job('other-prompt', { params: { prompt: 'stop' } }), job('landed'),
  ] } } })
  const q = { model: 'm', prompt: 'go', sinceMs: since, knownIds: new Set(['known']) }
  assert.deepEqual(await cli.findLanded(q), { id: 'landed' })
  assert.equal(await cli.findLanded({ ...q, knownIds: ['known', 'landed'] }), null)

  answer({ 'generate list': { code: 1, err: 'Error: 401 Unauthorized' } })
  await assert.rejects(cli.findLanded(q), /auth login/)
})

test('account reads `account status` as lib/account.ts does', async () => {
  answer({ 'account status': { out: { email: 'a@b.test', credits: 12.5, subscription_plan_type: 'ultra' } } })
  assert.deepEqual(await cli.account(), { ok: true, provider: 'cli', label: 'a@b.test', plan: 'ultra', credits: 12.5 })
  assert.deepEqual(calls(), [['account', 'status', '--json']])

  answer({ 'account status': { out: { email: 'a@b.test' } } })
  assert.deepEqual(await cli.account(), { ok: true, provider: 'cli', label: 'a@b.test', plan: null, credits: null })

  answer({ 'account status': { code: 1, err: 'Error: Not authenticated.' } })
  const bad = await cli.account()
  assert.equal(bad.ok, false)
  assert.match(bad.reason, /auth login/)
})

test('ready, and no submission record to keep', async () => {
  answer({ 'auth token': { out: 'tok' }, 'workspace status': { out: 'ws' } })
  assert.deepEqual(await cli.ready(), { ok: true, reason: null })
  assert.equal(await cli.pending('J-1'), null)
  await cli.settle('J-1')
})

test('the kill time is longer than the CLI wait timeout', () => {
  assert.equal(mod.generateKillMs(cfg), 30 * 60_000)
  assert.equal(mod.generateKillMs({}), 30 * 60_000)
  assert.equal(mod.generateKillMs({ waitTimeout: '1h' }), 65 * 60_000)
  assert.equal(mod.durationMs('90s'), 90_000)
  assert.equal(mod.durationMs('soon'), null)
})

test('getProvider hands out both providers and refuses anything else', async () => {
  const { getProvider } = await import('./lib/providers/index.mjs')
  assert.equal(getProvider('cli'), cli)
  assert.equal(getProvider('api').name, 'api')
  assert.equal(getProvider('api').unit, 'usd')
  for (const bad of ['', 'CLI', 'web', undefined, null, 'toString', '__proto__']) {
    assert.throws(() => getProvider(bad), /unknown provider/)
  }
})

test('findLanded refuses to run without the ledger ids, before asking the CLI', async () => {
  await assert.rejects(cli.findLanded({ model: 'm', prompt: 'go', sinceMs: 0 }), /needs knownIds/)
  assert.deepEqual(calls(), [])
})
