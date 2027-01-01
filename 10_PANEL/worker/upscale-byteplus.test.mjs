import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { startStubMediakit } from '../scripts/stub-mediakit.mjs'
import { parseLedger } from './lib/spend.mjs'

/** The Upscale button in API mode: BytePlus, in dollars. Against a fake on this computer; nothing is paid. */

const HERE = path.dirname(fileURLToPath(import.meta.url))
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'fmfd-bp-'))
const ROOT = path.join(TMP, 'tst')
const KEY = 'mk-test-key'
const CONFIG = JSON.parse(fs.readFileSync(path.join(HERE, 'config.json'), 'utf8'))
const cfg = { ...CONFIG, api: { ...CONFIG.api, perJobCostCeilingUsd: 5, costCeilingUsd: 20 } }
const P = (...x) => path.join(ROOT, '00_PROJECT', ...x)
let bp
let lib

const box = (name, ...parts) => {
  const body = Buffer.concat(parts)
  const head = Buffer.alloc(8)
  head.writeUInt32BE(body.length + 8, 0)
  head.write(name, 4, 'latin1')
  return Buffer.concat([head, body])
}
const u32 = (...v) => { const b = Buffer.alloc(v.length * 4); v.forEach((x, i) => b.writeUInt32BE(x, i * 4)); return b }
function video(w, h, fps, seconds) {
  const hdlr = (kind) => box('hdlr', u32(0, 0), Buffer.from(kind))
  const picture = box('trak', box('tkhd', Buffer.alloc(76), u32(w * 65536, h * 65536)), box('mdia', box('mdhd', u32(0, 0, 0, 24000, 24000 * seconds, 0)), hdlr('vide'), box('minf', box('stbl', box('stts', u32(0, 1, fps * seconds, 24000 / fps))))))
  return Buffer.concat([box('ftyp', Buffer.from('isom')), box('moov', picture, box('trak', box('mdia', hdlr('soun'))))])
}

before(async () => {
  for (const d of ['queue', 'review', 'registry', 'sync']) fs.mkdirSync(P(d), { recursive: true })
  fs.writeFileSync(path.join(ROOT, 'project.json'), JSON.stringify({ schema: 1, name: 'Test', slug: 'tst', code: 'TST', description: '', created: '2026-09-26' }))
  fs.writeFileSync(P('registry/ENTITIES.csv'), 'id,short_id,kind,number,slug,name,family,status,canonical_variant,variant_count,folder,related,flags,description\n')
  fs.writeFileSync(P('registry/ASSET_MANIFEST.csv'), 'filename,entity_id,variant,take,role,status,folder,source,original_name,added,notes\n')
  fs.writeFileSync(P('sync/JOB_LEDGER.csv'), 'job_id,content_hash,author,type,target,resolved_target,variant,engine,state,ingested,source_file,parent_job_id,hf_job_id,attempt,cost,machine,provider,cost_usd\r\n')
  fs.writeFileSync(P('queue/state.test-a.json'), JSON.stringify({ processedJobs: [], processedDecisions: [], processedRequests: [], spentCredits: 0 }))
  fs.writeFileSync(path.join(TMP, 'config.json'), JSON.stringify(cfg))
  bp = await startStubMediakit({ key: KEY, output: video(3840, 2160, 24, 15) })
  Object.assign(process.env, {
    SHM_ROOT: ROOT, SHM_PROJECTS: TMP, SHM_MACHINE: 'test-a', SHM_GIT_GUARD: 'off', SHM_CONFIG: path.join(TMP, 'config.json'),
    SHM_HIGGSFIELD_JS: path.resolve(HERE, '../scripts/stub-higgsfield.js'), SHM_BYTEPLUS_API_BASE: bp.url, BYTEPLUS_MEDIAKIT_API_KEY: KEY,
  })
  process.env.STUB_LOG = path.join(TMP, 'cli.jsonl')
  // No Higgsfield key at all: an upscale in API mode must not need one.
  delete process.env.HF_API_KEY
  delete process.env.HF_API_SECRET
  lib = { ...(await import('./lib/providers/mediakit.mjs')), ...(await import('./lib/providers/index.mjs')) }
})
after(async () => { await bp.close(); fs.rmSync(TMP, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }) })

const lines = (f) => (fs.existsSync(f) ? fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [])
const fast = (over = {}) => lib.createMediakitProvider({ retryDelaysMs: [1, 1], pollMs: 1, pollMaxMs: 5, ...over })
const submits = () => bp.calls.filter((c) => c.path.endsWith('/enhance-video'))
const recordOf = (id) => P('queue/api', `${id}.json`)
const source = (name = 'in.mp4', bytes = video(1920, 1080, 24, 15)) => { const f = path.join(TMP, name); fs.writeFileSync(f, bytes); return f }
const params = (file = source()) => ({ tool_version: 'standard', scene: 'aigc', resolution: '4k', video_references: [file] })

test('the price is BytePlus\'s list: length x size x frame rate, and never a guess', () => {
  const p = (w, h, fps, duration, more = {}) => lib.upscalePrice({ width: w, height: h, fps, duration }, { tool_version: 'standard', ...lib.fourK({ width: w, height: h }), ...more })
  assert.equal(p(1920, 1080, 24, 15), 0.4132)
  assert.equal(p(1080, 1920, 30, 60), 1.6528)
  assert.equal(p(1920, 1080, 60, 60), 3.3056)
  assert.equal(p(1920, 1080, 24, 60, { tool_version: 'professional' }), 16.528)
  // Wider than 16:9 stays within 4k: the preset would overshoot into the dearer size.
  for (const [w, h] of [[2520, 1080], [854, 480], [864, 480]]) {
    const { resolution_limit: short } = lib.fourK({ width: w, height: h })
    assert.ok((short * w) / h <= 3840 && short % 2 === 0, `${w}x${h}`)
    assert.equal(p(w, h, 24, 60), 1.6528)
  }
  for (const bad of [p(1920, 1080, null, 15), p(1920, 1080, 24, null), p(1920, 1080, 24, 15, { tool_version: 'x' }), lib.upscalePrice(null, {})]) assert.ok(Number.isNaN(bad))
})

test('only an API upscale goes to BytePlus', () => {

  assert.equal(lib.providerForJob({ provider: 'api', upscale: {} }).service, 'BytePlus')
  assert.equal(lib.providerForJob({ provider: 'api' }), lib.getProvider('api'))
  assert.equal(lib.providerForJob({ upscale: {} }), lib.getProvider('cli'))
})

test('a lost answer is asked again with the same token, and is one task', async () => {
  let lost = 1
  bp.trouble = (c) => (c.path.endsWith('/enhance-video') && lost-- > 0 ? 'drop' : null)
  const tasks = bp.tasks.size
  const r = await fast().create({ jobId: 'J-LOST', params: params(), cfg })
  bp.trouble = null
  assert.equal(r.outcome, 'completed', r.reason)
  assert.equal(bp.tasks.size, tasks + 1)
  assert.deepEqual([...new Set(submits().slice(-2).map((c) => c.body.client_token))].length, 1)
  // The video went up with the signed headers, and the key stayed away from that address and from disk.
  const put = bp.calls.find((c) => c.path.startsWith('/put/'))
  assert.deepEqual([put.headers['x-signed'], put.headers['content-type'], put.headers.authorization], ['yes', 'video/mp4', undefined])
  assert.ok(!fs.readFileSync(recordOf('J-LOST'), 'utf8').includes(KEY))
})

test('a crash after sending resumes the same task; a day later it is never sent again', async () => {
  bp.trouble = (c) => (c.path.endsWith('/enhance-video') ? 'drop' : null)
  const first = await fast().create({ jobId: 'J-CRASH', params: params(), cfg })
  bp.trouble = null
  assert.equal(first.outcome, 'unsure')
  const n = bp.tasks.size
  const old = fs.readFileSync(recordOf('J-CRASH'), 'utf8')
  const sent = submits().length
  fs.writeFileSync(recordOf('J-CRASH'), JSON.stringify({ ...JSON.parse(old), createdAt: new Date(Date.now() - 24 * 3600_000).toISOString() }))
  const late = await fast().create({ jobId: 'J-CRASH', params: params(), cfg })
  assert.equal(late.outcome, 'blocked')
  assert.match(late.reason, /could buy it twice: check the BytePlus console/)
  assert.equal(submits().length, sent)
  fs.writeFileSync(recordOf('J-CRASH'), old)
  assert.equal((await fast().create({ jobId: 'J-CRASH', params: params(), cfg })).outcome, 'completed')
  assert.equal(bp.tasks.size, n)
})

test('a wrong key, a refusal and a failed task say so, never show the key, and leave nothing half-sent', async () => {
  process.env.BYTEPLUS_MEDIAKIT_API_KEY = 'an-ark-key-instead'
  const r = await fast().create({ jobId: 'J-KEY', params: params(), cfg })
  const ready = await fast().ready()
  process.env.BYTEPLUS_MEDIAKIT_API_KEY = KEY
  assert.equal(r.outcome, 'blocked')
  assert.match(r.reason, /ModelArk key does not work/)
  assert.deepEqual([ready.ok, JSON.stringify([r, ready]).includes('an-ark-key')], [false, false])
  assert.ok(!fs.existsSync(recordOf('J-KEY')))

  bp.trouble = (c) => (c.path.endsWith('/enhance-video') ? 400 : null)
  assert.equal((await fast().create({ jobId: 'J-BAD', params: params(), cfg })).outcome, 'failed')
  assert.ok(!fs.existsSync(recordOf('J-BAD')))
  bp.trouble = (c) => { if (c.path.includes('/tasks/')) [...bp.tasks.values()].at(-1).fails = 'unreadable'; return null }
  const failed = await fast().create({ jobId: 'J-FAILS', params: params(), cfg })
  bp.trouble = null
  assert.deepEqual([failed.outcome, /unreadable/.test(failed.reason)], ['failed', true])
})

test('no key, a sandbox without a fake, and another computer\'s address are all refused before anything is sent', async () => {
  const calls = bp.calls.length
  const without = async (env) => {
    const old = { ...process.env }
    Object.assign(process.env, env)
    for (const [k, v] of Object.entries(env)) if (v === undefined) delete process.env[k]
    try { return (await fast().create({ jobId: 'J-NO', params: params(), cfg })).reason } finally { Object.assign(process.env, old) }
  }
  assert.match(await without({ BYTEPLUS_MEDIAKIT_API_KEY: undefined }), /no BytePlus key is set/)
  assert.match(await without({ SHM_BYTEPLUS_API_BASE: undefined }), /sandbox/)
  assert.match(await without({ SHM_BYTEPLUS_API_BASE: 'https://example.com' }), /is refused/)
  assert.equal(bp.calls.length, calls)
})

test('from the button to Review: priced in dollars, bought once at that price, booked to BytePlus', async () => {
  fs.rmSync(P('queue/api'), { recursive: true, force: true }) // the records the tests above left
  const dir = path.join(ROOT, '09_OUTPUT/_staging/hf-take')
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'T01.mp4'), video(1920, 1080, 24, 15))
  fs.writeFileSync(path.join(dir, 'job.json'), JSON.stringify({ jobId: 'J-SRC', hfJobId: 'hf-take', target: 'TST-EP001-SC001-SH0010', variant: 'V01', stage: 'final', model: 'seedance_2_5', prompt: 'a hall', params: { resolution: '1080p', duration: 15 }, refs: [] }))
  const ask = (r) => fs.appendFileSync(P('review/JOB_REQUESTS.jsonl'), JSON.stringify({ ts: new Date().toISOString(), reviewer: 'hamed', machine: 'test-a', provider: 'api', ...r }) + '\n')
  const answers = (id) => lines(P('queue/JOB_REQUEST_RESULTS.jsonl')).filter((e) => e.reqId === id)
  const run = () => new Promise((done) => {
    const child = spawn(process.execPath, [path.join(HERE, 'worker.mjs'), '--once'], { env: process.env })
    let out = ''
    for (const s of [child.stdout, child.stderr]) s.on('data', (d) => { out += d })
    child.on('close', (code) => { assert.equal(code, 0, out); done(out) })
  })
  ask({ id: 'jr_price', type: 'upscale.price', hfJobId: 'hf-take', take: 'T01' })
  const before = submits().length
  const priced = await run()
  assert.equal(answers('jr_price').find((e) => e.event === 'upscale.priced')?.usd, 0.4132, priced + JSON.stringify(answers('jr_price')))
  assert.equal(submits().length, before, 'pricing sends nothing')

  // The same figure in credits is not the same price.
  ask({ id: 'jr_wrong', type: 'upscale.approve', priceId: 'jr_price', expectedTotal: 0.4132 })
  // Approved with the switch moved to CLI: it still runs where it was priced.
  ask({ id: 'jr_yes', type: 'upscale.approve', priceId: 'jr_price', provider: 'cli', expectedTotal: null, expectedTotalUsd: 0.4132 })
  await run()
  const out = await run() // one pass queues it, the next runs it
  assert.match(answers('jr_wrong')[0].reason, /price is \$0\.413, not 0\.413 credits/)
  const row = parseLedger(fs.readFileSync(P('sync/JOB_LEDGER.csv'), 'utf8')).rows.at(-1)
  assert.ok(row, out)
  assert.deepEqual([row.state, row.engine, row.provider, row.cost, row.cost_usd, row.type], ['GENERATED', 'byteplus', 'api', '', '0.4132', 'generate.video'], out)
  assert.equal(submits().length, before + 1)
  const sent = submits().at(-1).body
  assert.deepEqual(Object.keys(sent).sort(), ['client_token', 'resolution', 'scene', 'tool_version', 'video_url'], 'the video and its settings, no prompt')
  const made = JSON.parse(fs.readFileSync(path.join(ROOT, '09_OUTPUT/_staging', row.hf_job_id, 'job.json'), 'utf8'))
  assert.deepEqual([made.provider, made.costUsd, made.costCredits, made.upscale.hfJobId, made.upscale.soundLost], ['api', 0.4132, null, 'hf-take', undefined])
  assert.deepEqual(fs.readdirSync(P('queue/api')).filter((f) => f.startsWith(row.job_id)), [], 'its record is settled')
  await run()
  assert.equal(submits().length, before + 1)
})
