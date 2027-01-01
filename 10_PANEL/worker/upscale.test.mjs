import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

/** The Upscale button's worker side, on a throwaway project with a fake CLI. Nothing is generated. */

const HERE = path.dirname(fileURLToPath(import.meta.url))
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'fmfd-upscale-'))
const ROOT = path.join(TMP, 'tst')
const CLI = path.join(TMP, 'fake-cli.cjs')
const CALLS = path.join(TMP, 'calls.jsonl')
const cfg = { videoFinalResolution: '1080p', videoDraftResolution: '480p', upscale: { model: 'bytedance_video_upscale', resolution: '4k', model_version: 'standard', preset: 'aigc' } }
const state = { processedRequests: [], processedJobs: [] }
let lib = {}
let n = 0

const box = (name, ...parts) => {
  const body = Buffer.concat(parts)
  const head = Buffer.alloc(8)
  head.writeUInt32BE(body.length + 8, 0)
  head.write(name, 4, 'latin1')
  return Buffer.concat([head, body])
}
const u32 = (...v) => { const b = Buffer.alloc(v.length * 4); v.forEach((x, i) => b.writeUInt32BE(x, i * 4)); return b }
/** The smallest .mp4 that says what the worker reads: size, frame rate, sound. */
function video(w, h, fps, sound) {
  const hdlr = (kind) => box('hdlr', u32(0, 0), Buffer.from(kind))
  const mdhd = box('mdhd', u32(0, 0, 0, 24000, 24000 * 5, 0))
  const stts = box('stts', u32(0, 1, fps * 5, 24000 / fps))
  const picture = box('trak', box('tkhd', Buffer.alloc(76), u32(w * 65536, h * 65536)), box('mdia', mdhd, hdlr('vide'), box('minf', box('stbl', stts))))
  return Buffer.concat([box('ftyp', Buffer.from('isom')), box('mdat', Buffer.alloc(40)), box('moov', picture, ...(sound ? [box('trak', box('mdia', hdlr('soun')))] : []))])
}

before(async () => {
  for (const d of ['00_PROJECT/queue', '00_PROJECT/review', '00_PROJECT/registry', '00_PROJECT/sync', '09_OUTPUT/_staging']) fs.mkdirSync(path.join(ROOT, d), { recursive: true })
  fs.writeFileSync(path.join(ROOT, 'project.json'), JSON.stringify({ schema: 1, name: 'Test', slug: 'tst', code: 'TST', description: '', created: '2026-09-26' }))
  fs.writeFileSync(path.join(ROOT, '00_PROJECT/registry/ENTITIES.csv'), 'id,short_id,kind,number,slug,name,family,status,canonical_variant,variant_count,folder,related,flags,description\n')
  fs.writeFileSync(path.join(ROOT, '00_PROJECT/registry/ASSET_MANIFEST.csv'), 'filename,entity_id,variant,take,role,status,folder,source,original_name,added,notes\n')
  fs.copyFileSync(path.join(HERE, 'MODEL_CATALOG.json'), path.join(TMP, '.model-catalog.json'))
  fs.writeFileSync(CLI, [
    "const fs = require('fs')", 'const a = process.argv.slice(2)',
    `fs.appendFileSync(${JSON.stringify(CALLS)}, JSON.stringify(a) + '\\n')`,
    "if (a[0] === 'generate' && a[1] === 'cost') process.stdout.write(JSON.stringify({ credits: 12.08 }))",
    "else if (a[0] === 'generate') process.exit(1)", "else process.stdout.write('ok')",
  ].join('\n'))
  Object.assign(process.env, { SHM_ROOT: ROOT, SHM_PROJECTS: TMP, SHM_HIGGSFIELD_JS: CLI, SHM_MACHINE: 'test-a', SHM_GIT_GUARD: 'off' })
  lib = { project: await import('./lib/project.mjs'), requests: await import('./lib/job-requests.mjs'), plan: await import('./lib/plan.mjs'), mp4: await import('./lib/mp4.mjs') }
  lib.requests.configure(cfg)
})
after(() => fs.rmSync(TMP, { recursive: true, force: true }))

const lines = (f) => (fs.existsSync(f) ? fs.readFileSync(f, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [])
const of = (req, event) => lines(lib.project.P.jobRequestResults).find((e) => e.reqId === req.id && e.event === event)
const queue = () => lines(lib.project.P.queue)
async function send(req) {
  const full = { id: `jr_${String(++n).padStart(4, '0')}`, reviewer: 'hamed', machine: 'test-a', provider: 'cli', ...req }
  await lib.project.appendJsonl(lib.project.P.jobRequests, full)
  await lib.requests.runJobRequests(state)
  return full
}
function take(hf, bytes, extra = {}, name = 'T01.mp4') {
  const dir = path.join(ROOT, '09_OUTPUT/_staging', hf)
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, name), bytes)
  fs.writeFileSync(path.join(dir, 'job.json'), JSON.stringify({ jobId: `J-${hf}`, hfJobId: hf, target: 'TST-EP001-SC001-SH0010', variant: 'V01', stage: 'final', model: 'seedance_2_5', prompt: 'a hall', params: { resolution: '1080p', duration: 5 }, refs: ['@PRP-001'], ...extra }))
}
const ask = (hfJobId, extra = {}) => send({ type: 'upscale.price', hfJobId, take: 'T01', ...extra })

test('size, frame rate and sound are read from the file; anything else is not known', async () => {
  const f = path.join(TMP, 'a.mp4')
  fs.writeFileSync(f, video(1920, 1080, 30, true))
  assert.deepEqual(await lib.mp4.mp4Info(f), { width: 1920, height: 1080, fps: 30, duration: 5, hasAudio: true })
  fs.writeFileSync(f, 'not a video at all')
  assert.equal(await lib.mp4.mp4Info(f), null)
})

test('an upscale is priced, then queued as the video itself, with no prompt and no references', async () => {
  take('hf-one', video(1920, 1080, 30, true))
  const priced = await ask('hf-one')
  await lib.requests.priceUpscaleAsks(state)
  assert.equal(of(priced, 'upscale.priced').credits, 12.08)
  assert.equal(queue().length, 0)

  const wrong = await send({ type: 'upscale.approve', priceId: priced.id, expectedTotal: 5 })
  assert.match(of(wrong, 'rejected').reason, /price is 12.08 credits, not 5/)
  const yes = await send({ type: 'upscale.approve', priceId: priced.id, expectedTotal: 12.08 })
  const job = queue().at(-1)
  assert.equal(job.parentJobId, 'J-hf-one')
  assert.equal(job.stage, 'final')
  const again = await send({ type: 'upscale.approve', priceId: priced.id, expectedTotal: 12.08 })
  assert.match(of(again, 'rejected').reason, /already queued/)
  assert.equal(queue().length, 1)

  // The take can be decided, and so moved, while the upscale waits.
  fs.rmSync(path.join(ROOT, '09_OUTPUT/_staging/hf-one'), { recursive: true })
  const plan = await lib.plan.planJob(job, [], [], { cfg })
  assert.deepEqual(plan.params, { resolution: '4k', model_version: 'standard', preset: 'aigc', fps: 30, video_references: [path.join(ROOT, '09_OUTPUT/_uploads', yes.id, 'source.mp4')] })
  assert.equal(plan.model, 'bytedance_video_upscale')
})

test('Topaz is priced from its published rate, and that approved estimate goes with the job', async () => {
  take('hf-topaz', video(1920, 1080, 30, true))
  const calls = lines(CALLS).length
  const priced = await ask('hf-topaz', { tool: 'topaz' })
  await lib.requests.priceUpscaleAsks(state)
  const e = of(priced, 'upscale.priced')
  assert.deepEqual([e.credits, e.estimated], [5, true])
  assert.equal(lines(CALLS).slice(calls).some((a) => a[1] === 'cost'), false, 'Higgsfield cannot price it')
  await send({ type: 'upscale.approve', priceId: priced.id, expectedTotal: 5 })
  const job = queue().at(-1)
  assert.deepEqual([job.model, job.params.resolution, job.upscale.tool, job.upscale.estimate], ['topaz_video', '4k', 'topaz', 5])
  const plan = await lib.plan.planJob(job, [], [], { cfg })
  assert.equal(plan.params.resolution, '2160p')
  assert.deepEqual(Object.keys(plan.params), ['resolution', 'video_references'])
  assert.deepEqual(plan.estimate, { unit: 'credits', value: 5 })
  assert.equal(plan.waitTimeout, '180m')
})

test('a Topaz mode is sent as its model id, and another one having run is noticed', async () => {
  const priced = await ask('hf-topaz', { tool: 'topaz-starlight' })
  await lib.requests.priceUpscaleAsks(state)
  assert.equal(of(priced, 'upscale.priced').credits, 20)
  await send({ type: 'upscale.approve', priceId: priced.id, expectedTotal: 20 })
  const job = queue().at(-1)
  const plan = await lib.plan.planJob(job, [], [], { cfg })
  assert.deepEqual(plan.params.enhancement, { model: 'slp-2.5' })
  const { paramsToArgs } = await import('./lib/hf.mjs')
  assert.ok(paramsToArgs(plan.params).includes('{"model":"slp-2.5"}'))
  const { topazRan, TOOLS } = await import('./lib/upscale.mjs')
  const raw = (model) => [{ params: { enhancement: { model } } }]
  assert.deepEqual([topazRan(job, raw('slp-2.5')), topazRan(job, raw('prob-4')), topazRan(job, null)], [null, 'prob-4', null])
  const { UPSCALE_TOOLS } = await import('../lib/upscale.ts')
  assert.deepEqual(UPSCALE_TOOLS.map((t) => t.id).sort(), [...TOOLS].sort(), 'the panel and the worker offer the same')
})

test('ByteDance Pro is priced live and sent as pro; an unknown tool, and Topaz in API mode, are refused', async () => {
  const priced = await ask('hf-topaz', { tool: 'bytedance-pro' })
  await lib.requests.priceUpscaleAsks(state)
  assert.equal(of(priced, 'upscale.priced').estimated, undefined)
  await send({ type: 'upscale.approve', priceId: priced.id, expectedTotal: 12.08 })
  const plan = await lib.plan.planJob(queue().at(-1), [], [], { cfg })
  assert.deepEqual([plan.model, plan.params.model_version, plan.params.resolution, plan.estimate], ['bytedance_video_upscale', 'pro', '4k', undefined])
  assert.match(of(await ask('hf-topaz', { tool: 'zzz' }), 'rejected').reason, /unknown upscaler/)
  assert.match(of(await ask('hf-topaz', { tool: 'topaz', provider: 'api' }), 'rejected').reason, /only in CLI mode/)
})

test('an upscale is not a final of its draft, and is never regenerated', async () => {
  const q = [{ jobId: 'J-U', parentJobId: 'J-D', stage: 'final', upscale: {} }, { jobId: 'J-F', parentJobId: 'J-D', stage: 'final' }]
  assert.equal((await lib.requests.finalsOf(q, 'J-D', async () => true)).made, 1)
  const job = queue()[0]
  state.processedJobs.push(job.jobId)
  const r = await send({ type: 'regenerate', jobId: job.jobId, decisionId: '' })
  assert.match(of(r, 'rejected').reason, /upscaled copy of J-hf-one/)
})

test('what cannot be upscaled is refused with the reason', async () => {
  take('hf-big', video(3840, 2160, 24, false))
  const before = queue().length
  assert.match(of(await ask('hf-big'), 'rejected').reason, /already 4k/)
  take('hf-pic', 'x', {}, 'T01.png')
  assert.match(of(await ask('hf-pic'), 'rejected').reason, /only a video/)
  assert.match(of(await ask('hf-gone'), 'rejected').reason, /no longer waiting/)
  take('hf-wide', video(2880, 1620, 24, false))
  assert.match(of(await ask('hf-wide', { provider: 'api' }), 'rejected').reason, /larger than 2K/)
  assert.equal(queue().length, before)
})

test('a draft that can still be finished is refused, with what to do instead; once finished it is not', async () => {
  const draft = { stage: 'draft', hfDraft: true, params: { resolution: '480p', duration: 5 } }
  take('hf-draft', video(854, 480, 24, true), draft)
  assert.match(of(await ask('hf-draft'), 'rejected').reason, /finished, not upscaled: accept it on Review/)
  await lib.project.appendJsonl(lib.project.P.queue, { jobId: 'J-OF-DRAFT', parentJobId: 'J-hf-draft', stage: 'final' })
  assert.ok(of(await ask('hf-draft'), 'upscale.received'))
  take('hf-plain', video(854, 480, 24, true), { ...draft, hfDraft: undefined })
  assert.ok(of(await ask('hf-plain'), 'upscale.received'), 'an ordinary 480p has no finish')
})

test('an accepted video is upscaled from where it was filed, which stays as it is', async () => {
  const file = '07_EPISODES/TST-EP001/shots/TST-EP001-SC009-SH0010_V01.mp4'
  const at = path.join(ROOT, file)
  const bytes = video(1920, 1080, 24, true)
  take('hf-filed', bytes)
  fs.mkdirSync(path.dirname(at), { recursive: true })
  fs.renameSync(path.join(ROOT, '09_OUTPUT/_staging/hf-filed/T01.mp4'), at)
  const priced = await ask('hf-filed', { jobId: 'J-hf-filed', file })
  await lib.requests.priceUpscaleAsks(state)
  assert.equal(of(priced, 'upscale.priced').credits, 12.08)
  await send({ type: 'upscale.approve', priceId: priced.id, expectedTotal: 12.08 })
  const job = queue().at(-1)
  assert.deepEqual([job.parentJobId, job.upscale.hfJobId, job.upscale.from], ['J-hf-filed', 'hf-filed', '1080p'])
  assert.deepEqual(fs.readFileSync(path.join(ROOT, job.upscale.file)), bytes)
  assert.deepEqual(fs.readFileSync(at), bytes)

  // Made on another machine: no sidecar here, so its queue line says what it is.
  await lib.project.appendJsonl(lib.project.P.queue, { jobId: 'J-far', target: 'TST-EP001-SC009-SH0010', variant: 'V01', stage: 'final', params: { resolution: '1080p' }, prompt: 'x' })
  assert.ok(of(await ask('hf-far-away', { jobId: 'J-far', file }), 'upscale.received'))
  assert.match(of(await ask('hf-nobody', { jobId: 'J-none', file }), 'rejected').reason, /not where it was filed/)
})

test('a filed video is only ever one of this project\'s own, here, and no draft that can be finished', async () => {
  take('hf-any', video(1920, 1080, 24, true))
  fs.writeFileSync(path.join(TMP, 'outside.mp4'), video(1920, 1080, 24, true))
  for (const file of ['../outside.mp4', path.join(TMP, 'outside.mp4'), '07_EPISODES/../../outside.mp4', '09_OUTPUT/_staging/hf-any/T01.mp4', '07_EPISODES/gone.mp4']) {
    assert.match(of(await ask('hf-any', { file }), 'rejected').reason, /not where it was filed/, file)
  }
  const pointer = '07_EPISODES/TST-EP001/shots/pointer.mp4'
  fs.writeFileSync(path.join(ROOT, pointer), 'version https://git-lfs.github.com/spec/v1\noid sha256:0\nsize 9\n')
  assert.match(of(await ask('hf-any', { file: pointer }), 'rejected').reason, /pointer.mp4 has not been downloaded on this computer: run git lfs pull/)
  take('hf-kept', video(854, 480, 24, true), { stage: 'draft', hfDraft: true, params: { resolution: '480p' } })
  const draft = '09_OUTPUT/_drafts/hf-kept/T01.mp4'
  fs.mkdirSync(path.dirname(path.join(ROOT, draft)), { recursive: true })
  fs.renameSync(path.join(ROOT, '09_OUTPUT/_staging/hf-kept/T01.mp4'), path.join(ROOT, draft))
  assert.match(of(await ask('hf-kept', { file: draft }), 'rejected').reason, /finished, not upscaled: make its final/)
})

// ---- "Upload a video" on Review (worker/lib/video-upload.mjs)
async function upload(bytes, target, extra = {}, name = 'source.mp4') {
  const id = `jr_up${String(++n).padStart(4, '0')}`
  const dir = path.join(ROOT, '09_OUTPUT/_uploads', id)
  fs.mkdirSync(dir, { recursive: true })
  if (bytes) fs.writeFileSync(path.join(dir, name), bytes)
  return send({ id, type: 'video.upload', file: `09_OUTPUT/_uploads/${id}/${name}`, originalName: 'my clip.mp4', target, ...extra })
}
const sidecarOf = (req) => JSON.parse(fs.readFileSync(path.join(ROOT, '09_OUTPUT/_staging', `upload-${req.id}`, 'job.json'), 'utf8'))

test('sizes are named the way people say them', () => {
  const name = (width, height) => lib.mp4.sizeName({ width, height })
  assert.deepEqual([name(1920, 1080), name(1080, 1920), name(1920, 804), name(864, 496), name(1280, 720), name(3840, 2160)], ['1080p', '1080p', '1080p', '480p', '720p', '4k'])
})

test('an uploaded video is a take of its plan, never run, and can be upscaled', async () => {
  const before = queue().length
  const a = await upload(video(1920, 1080, 24, true), 'NEXT/EP001', { label: 'PLAN 09', provider: 'api' })
  const s = sidecarOf(a)
  const job = queue().at(-1)
  assert.equal(queue().length, before + 1)
  assert.match(s.target, /^TST-EP001-SC\d{3}-SH0010$/)
  assert.equal(s.label, 'PLAN 09')
  assert.equal(s.params.resolution, '1080p')
  assert.deepEqual(s.refs, [])
  assert.ok(state.processedJobs.includes(job.jobId), 'it is settled, so no pass runs it')
  assert.match((await lib.plan.planJob(job, [], [], { cfg })).skip, /not generated/)
  assert.equal(fs.existsSync(path.join(ROOT, '09_OUTPUT/_uploads', a.id)), false)

  // Another take of the same plan keeps its number and its name; the next new one gets the next number.
  const b = sidecarOf(await upload(video(1280, 720, 24, true), s.target, { label: 'ignored' }))
  assert.deepEqual([b.target, b.label], [s.target, 'PLAN 09'])
  const c = sidecarOf(await upload(video(1280, 720, 24, true), 'NEXT/EP001'))
  assert.equal(Number(c.target.slice(13, 16)), Number(s.target.slice(13, 16)) + 1)

  const priced = await ask(`upload-${a.id}`)
  await lib.requests.priceUpscaleAsks(state)
  assert.equal(of(priced, 'upscale.priced').credits, 12.08)
  await send({ type: 'upscale.approve', priceId: priced.id, expectedTotal: 12.08 })
  const up = queue().at(-1)
  assert.deepEqual([up.parentJobId, up.target, up.label, up.upscale.from], [job.jobId, s.target, 'PLAN 09', '1080p'])
  assert.equal((await lib.plan.planJob(up, [], [], { cfg })).model, 'bytedance_video_upscale')
  assert.match(of(await send({ type: 'regenerate', jobId: job.jobId, decisionId: '' }), 'rejected').reason, /uploaded video/)
})

test('an upload interrupted half way is finished with the number it took, not a second one', async () => {
  const a = await upload(video(1920, 1080, 24, true), 'NEXT/EP001')
  const count = queue().length
  fs.rmSync(path.join(ROOT, '09_OUTPUT/_staging', `upload-${a.id}`, 'job.json'))
  state.processedRequests = state.processedRequests.filter((id) => id !== a.id)
  state.processedJobs = state.processedJobs.filter((id) => id !== queue().at(-1).jobId)
  await lib.requests.runJobRequests(state)
  assert.equal(queue().length, count)
  assert.equal(sidecarOf(a).target, queue().at(-1).target)
  assert.ok(state.processedJobs.includes(queue().at(-1).jobId))
})

test('an upload that cannot be used is refused, takes no number and leaves no file', async () => {
  const before = queue().length
  const bad = await upload(Buffer.from('not a video at all'), 'NEXT/EP001')
  assert.match(of(bad, 'rejected').reason, /could not be read/)
  assert.equal(fs.existsSync(path.join(ROOT, '09_OUTPUT/_uploads', bad.id)), false)
  assert.match(of(await upload(video(1920, 1080, 24, true), 'TST-EP001-SC099-SH0010'), 'rejected').reason, /not a shot of this project/)
  assert.match(of(await upload(video(1920, 1080, 24, true), 'NEXT/EP001', {}, 'source.webm'), 'rejected').reason, /MP4 or MOV/)
  assert.match(of(await upload(null, 'NEXT/EP001'), 'rejected').reason, /not there any more/)
  assert.match(of(await upload(video(1920, 1080, 24, true), 'NEXT/EP001', { file: '09_OUTPUT/_staging/hf-big/T01.mp4' }), 'rejected').reason, /not this request/)
  assert.equal(queue().length, before)
})
