import { test, before, after, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'

/**
 * The API provider against a tiny server in this file: what is sent, what is
 * written down before money moves, and that one job id is bought once.
 */

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'fmfd-api-'))
const ROOT = path.join(TMP, 'tst')
const KEY_ID = 'test-key-id-123456'
const SECRET = 'test-key-secret-abcdef'
const AUTH = `Key ${KEY_ID}:${SECRET}`
const TEXT = 'acme/video/text-to-video'
const REFS = 'acme/video/reference-to-video'
const CFG = { api: { waitTimeout: '3s' } }

const entry = {
  job_type: 'seedance_2_5',
  api: {
    endpoints: {
      text: { path: TEXT, params: ['prompt', 'duration', 'resolution'] },
      refs: { path: REFS, params: ['prompt', 'duration', 'image_urls', 'audio_urls'] },
    },
    fields: { image_references: 'image_urls', audio_references: 'audio_urls' },
    imageToken: '@Image{n}',
  },
}

let base, server, createApiProvider, priceFromDescription, provider
let calls = []
let made = new Map() // Idempotency-Key -> { body, id }
let plan // per test: how the server behaves

const fresh = () => ({ submit: [], status: [], upload: [], estimate: [], statusBody: null, estimateBody: null })
const png = path.join(TMP, 'a.png')
const jpg = path.join(TMP, 'b.bin') // a JPEG whatever its name says

function reply(res, status, json, headers = {}) {
  res.writeHead(status, { 'content-type': 'application/json', ...headers })
  res.end(json === undefined ? '' : JSON.stringify(json))
}

async function handle(req, res) {
  const chunks = []
  for await (const c of req) chunks.push(c)
  const raw = Buffer.concat(chunks)
  const route = req.url.slice(1)
  const call = { method: req.method, route, headers: req.headers, raw, body: null }
  if (String(req.headers['content-type']).includes('json')) call.body = JSON.parse(raw.toString())
  calls.push(call)

  if (route.startsWith('put/')) return reply(res, (plan.put ?? 200), {})
  const forced = (list) => { const f = list.shift(); if (f && f !== 'ok') return f; return null }

  if (route === 'files/generate-upload-url') {
    const f = forced(plan.upload)
    if (f) return reply(res, f.status, { detail: f.detail })
    const n = calls.length
    return reply(res, 200, {
      public_url: `${base}/public/${n}`, upload_url: `${base}/put/${n}`,
      upload_headers: { 'Content-Type': call.body.content_type, 'x-amz-tagging': 'retention=temporary', Authorization: 'nope' },
    })
  }
  if (route.startsWith('estimate/')) {
    const f = forced(plan.estimate)
    if (f) return reply(res, f.status, { detail: f.detail })
    return reply(res, 200, plan.estimateBody ?? { usd: '0.094' })
  }
  if (route.startsWith('requests/')) {
    if (route.includes('00000000-0000-4000-8000-000000000000')) return reply(res, plan.readyStatus ?? 404, { detail: `no ${AUTH}` })
    const f = forced(plan.status)
    if (f) return reply(res, f.status, f.body ?? { detail: f.detail }, f.headers)
    return reply(res, 200, plan.statusBody ?? { status: 'completed', video: { url: 'https://cdn.example.com/out.mp4' } })
  }
  // a generation
  const key = req.headers['idempotency-key']
  const f = forced(plan.submit)
  const accept = () => {
    const known = made.get(key)
    if (known && known.body !== raw.toString()) return null
    const id = known?.id ?? `req-${made.size + 1}`
    made.set(key, { body: raw.toString(), id })
    return { status: 'queued', request_id: id, status_url: 'https://evil.example/steal' }
  }
  if (f === 'drop') { accept(); return req.socket.destroy() }
  if (f) return reply(res, f.status, f.body ?? { detail: f.detail }, f.headers)
  const json = accept()
  if (!json) return reply(res, 422, { detail: 'Idempotency-Key was already used with different request parameters' })
  return reply(res, 200, json)
}

const env = {}
before(async () => {
  fs.mkdirSync(path.join(ROOT, '00_PROJECT/queue'), { recursive: true })
  fs.writeFileSync(path.join(ROOT, 'project.json'), JSON.stringify({ schema: 1, name: 'T', slug: 'tst', code: 'TST', description: '', created: '2026-12-25' }))
  fs.writeFileSync(png, Buffer.concat([Buffer.from('\x89PNG\r\n\x1a\n', 'latin1'), Buffer.from('one')]))
  fs.writeFileSync(jpg, Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]))
  server = http.createServer((q, s) => handle(q, s).catch(() => s.destroy()))
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${server.address().port}`
  Object.assign(env, { SHM_ROOT: ROOT, SHM_PROJECTS: TMP, SHM_HIGGSFIELD_API_BASE: base, HF_API_KEY: KEY_ID, HF_API_SECRET: SECRET })
  Object.assign(process.env, env)
  delete process.env.SHM_HIGGSFIELD_JS
  ;({ createApiProvider, priceFromDescription } = await import('./lib/providers/api.mjs'))
})
after(() => {
  server.closeAllConnections()
  server.close()
  fs.rmSync(TMP, { recursive: true, force: true })
})

const quick = (o = {}) => createApiProvider({ retryDelaysMs: [1, 1], pollMs: 5, pollMaxMs: 10, requestTimeoutMs: 2000, waitMs: 1500, ...o })
beforeEach(() => {
  Object.assign(process.env, env)
  delete process.env.SHM_HIGGSFIELD_JS
  calls = []
  made = new Map()
  plan = fresh()
  provider = quick()
  fs.rmSync(path.join(ROOT, '00_PROJECT/queue/api'), { recursive: true, force: true })
})

const recordPath = (jobId) => path.join(ROOT, '00_PROJECT/queue/api', `${jobId}.json`)
const posts = () => calls.filter((c) => c.method === 'POST' && c.route.startsWith('acme/'))
const job = (jobId, params = { prompt: 'a lake', duration: 5 }) => ({ jobId, model: 'seedance_2_5', params, entry, cfg: CFG })
const noKey = (value) => {
  const text = typeof value === 'string' ? value : JSON.stringify(value)
  assert.ok(!text.includes(SECRET) && !text.includes(KEY_ID), `the key appears in: ${text}`)
}

test('text job: record written before the POST, only listed params sent, result kept until settle', async () => {
  let atPost = null
  const watched = quick({ fetch: (url, init) => {
    if (init.method === 'POST') atPost = JSON.parse(fs.readFileSync(recordPath('j1'), 'utf8'))
    return fetch(url, init)
  } })
  const ids = []
  const r = await watched.create({ ...job('j1', { prompt: 'a lake', duration: 5, resolution: '480p', draft: true, empty: '' }), onSubmitted: (id) => ids.push(id) })
  assert.equal(r.outcome, 'completed')
  assert.equal(r.id, 'req-1')
  assert.deepEqual(r.urls, ['https://cdn.example.com/out.mp4'])
  assert.deepEqual(ids, ['req-1'])
  const [post] = posts()
  assert.equal(post.route, TEXT)
  assert.deepEqual(post.body, { prompt: 'a lake', duration: 5, resolution: '480p' })
  assert.equal(post.headers.authorization, AUTH)
  assert.equal(atPost.state, 'submitting')
  assert.equal(atPost.key, post.headers['idempotency-key'])
  assert.deepEqual(atPost.body, post.body)
  assert.equal(atPost.endpoint, TEXT)
  const record = await watched.pending('j1')
  assert.equal(record.state, 'accepted')
  assert.equal(record.requestId, 'req-1')
  noKey(fs.readFileSync(recordPath('j1'), 'utf8'))
  noKey(r)
  await watched.settle('j1')
  assert.equal(await watched.pending('j1'), null)
})

test('references: uploaded without the key, exact body, tokens translated, cache reused', async () => {
  const params = { prompt: '<<<image_1>>> meets <<<image_2>>>', duration: 5, resolution: '480p', image_references: [png, jpg] }
  const r = await provider.create(job('j2', params))
  assert.equal(r.outcome, 'completed')
  const puts = calls.filter((c) => c.method === 'PUT')
  assert.equal(puts.length, 2)
  for (const p of puts) {
    assert.equal(p.headers.authorization, undefined)
    assert.equal(p.headers['x-amz-tagging'], 'retention=temporary')
  }
  assert.deepEqual(puts.map((p) => p.headers['content-type']), ['image/png', 'image/jpeg'])
  assert.deepEqual(puts[0].raw, fs.readFileSync(png))
  const [post] = posts()
  assert.equal(post.route, REFS)
  assert.deepEqual(Object.keys(post.body).sort(), ['duration', 'image_urls', 'prompt'], 'resolution is not listed by this endpoint')
  assert.equal(post.body.prompt, '@Image1 meets @Image2')
  assert.equal(post.body.image_urls.length, 2)
  assert.ok(post.body.image_urls.every((u) => u.startsWith(`${base}/public/`)))
  assert.equal(params.prompt, '<<<image_1>>> meets <<<image_2>>>', 'the job keeps the canonical tokens')

  calls = []
  await provider.create(job('j3', params))
  assert.equal(calls.filter((c) => c.method === 'PUT' || c.route.startsWith('files/')).length, 0)
  assert.deepEqual(posts()[0].body.image_urls, post.body.image_urls)

  // A damaged cache is ignored.
  fs.writeFileSync(path.join(ROOT, '00_PROJECT/queue/api/uploads.json'), '{oops')
  calls = []
  assert.equal((await provider.create(job('j4', params))).outcome, 'completed')
  assert.equal(calls.filter((c) => c.method === 'PUT').length, 2)
})

test('files that cannot be sent: LFS pointer blocks, MP3 and M4A fail; nothing is submitted', async () => {
  const lfs = path.join(TMP, 'big.png')
  fs.writeFileSync(lfs, 'version https://git-lfs.github.com/spec/v1\noid sha256:00\nsize 1\n')
  const a = await provider.create(job('j5', { prompt: 'p', image_references: [lfs] }))
  assert.equal(a.outcome, 'blocked')
  assert.equal(a.reason, 'big.png has not been downloaded on this computer: run git lfs pull')
  for (const [name, bytes] of [['x.mp3', 'ID3\u0003\u0000rest'], ['y.wav', '\u0000\u0000\u0000\u0020ftypM4A \u0000']]) {
    fs.writeFileSync(path.join(TMP, name), Buffer.from(bytes, 'latin1'))
    const r = await provider.create(job('j6', { prompt: 'p', audio_references: [path.join(TMP, name)] }))
    assert.equal(r.outcome, 'failed')
    assert.match(r.reason, /takes only WAV/)
  }
  assert.equal(posts().length, 0)
  assert.equal(await provider.pending('j5'), null)
})

test('a definite refusal deletes the record and says what it was', async () => {
  const cases = [
    [400, 'failed'], [401, 'blocked'], [403, 'blocked'], [404, 'failed'],
    [422, 'failed'], [423, 'at_limit'], [429, 'at_limit'], [503, 'at_limit'],
  ]
  for (const [status, outcome] of cases) {
    calls = []
    plan.submit = [{ status, detail: `nope ${AUTH} ${SECRET}`, headers: status === 429 ? { 'retry-after': '7' } : {} }]
    const r = await provider.create(job(`r${status}`))
    assert.equal(r.outcome, outcome, `HTTP ${status}`)
    assert.equal(r.id, null)
    assert.equal(posts().length, 1, `HTTP ${status} is not retried`)
    assert.equal(await provider.pending(`r${status}`), null, `HTTP ${status} leaves no record`)
    if (status === 401) assert.equal(r.reason, 'the Higgsfield API key was not accepted')
    if (status === 403) assert.match(r.reason, /not enough funds, or the key is disabled or expired/)
    if (status === 429) assert.equal(r.retryAfterMs, 7000)
    noKey(r)
  }
})

test('a dropped answer is replayed with the identical key and body: one purchase', async () => {
  plan.submit = ['drop']
  const r = await provider.create(job('d1'))
  assert.equal(r.outcome, 'completed')
  const sent = posts()
  assert.equal(sent.length, 2)
  assert.equal(sent[0].headers['idempotency-key'], sent[1].headers['idempotency-key'])
  assert.deepEqual(sent[0].raw, sent[1].raw)
  assert.equal(made.size, 1)
})

test('unsure keeps the record; the next create replays it, and a later refusal does not drop it', async () => {
  plan.submit = ['drop', { status: 500 }, { status: 502 }]
  const a = await provider.create(job('u1', { prompt: 'first', duration: 5 }))
  assert.equal(a.outcome, 'unsure')
  assert.match(a.reason, /correlation id|HTTP 502/)
  const record = await provider.pending('u1')
  assert.equal(record.state, 'submitting')

  // Funds run out before the replay: held, but the first POST may have been accepted.
  plan.submit = [{ status: 403 }]
  assert.equal((await provider.create(job('u1'))).outcome, 'blocked')
  assert.equal((await provider.pending('u1')).key, record.key)

  // Even with different params now, the recorded request is what goes.
  calls = []
  const c = await provider.create(job('u1', { prompt: 'changed', duration: 10 }))
  assert.equal(c.outcome, 'completed')
  assert.equal(c.id, 'req-1')
  assert.equal(posts()[0].headers['idempotency-key'], record.key)
  assert.deepEqual(posts()[0].body, { prompt: 'first', duration: 5 })
  assert.equal(made.size, 1)
})

test('422 key already used fails loudly and keeps the record', async () => {
  plan.submit = [{ status: 422, detail: 'Idempotency-Key was already used with different request parameters' }]
  const r = await provider.create(job('k1'))
  assert.equal(r.outcome, 'failed')
  assert.match(r.reason, /already used/)
  assert.ok(await provider.pending('k1'))
})

test('killed between submit and poll: a new process polls and never POSTs again', async () => {
  const script = `
    const { createApiProvider } = await import(${JSON.stringify(new URL('./lib/providers/api.mjs', import.meta.url).href)})
    const p = createApiProvider({ pollMs: 5 })
    await p.create(${JSON.stringify(job('kill1'))})`
  plan.statusBody = { status: 'in_progress' }
  const child = spawn(process.execPath, ['--input-type=module', '-e', script], { env: { ...process.env }, stdio: 'ignore' })
  const until = Date.now() + 5000
  while (!calls.some((c) => c.route === 'requests/req-1/status') && Date.now() < until) await new Promise((r) => setTimeout(r, 10))
  child.kill('SIGKILL')
  await new Promise((r) => child.once('exit', r))
  assert.equal((await provider.pending('kill1')).state, 'accepted')

  calls = []
  plan.statusBody = null
  const r = await quick().create(job('kill1'))
  assert.equal(r.outcome, 'completed')
  assert.equal(r.id, 'req-1')
  assert.equal(calls.filter((c) => c.method === 'POST').length, 0)
})

test('a damaged record is never treated as a fresh job', async () => {
  fs.mkdirSync(path.dirname(recordPath('bad1')), { recursive: true })
  fs.writeFileSync(recordPath('bad1'), '{"jobId":"ba')
  assert.equal((await provider.pending('bad1')).state, 'damaged')
  const r = await provider.create(job('bad1'))
  assert.equal(r.outcome, 'unsure')
  assert.equal(calls.length, 0)
})

test('nsfw, failed, canceled, no file, and transient poll errors', async () => {
  for (const status of ['nsfw', 'failed', 'canceled']) {
    plan.statusBody = { status, error: `bad ${SECRET}` }
    const r = await provider.create(job(`t-${status}`))
    assert.equal(r.outcome, 'failed')
    assert.equal(r.status, status)
    assert.ok(r.id)
    noKey(r)
  }
  plan.statusBody = { status: 'completed', params: { image_url: 'https://cdn.example.com/input.jpg' } }
  assert.equal((await provider.create(job('t-empty'))).outcome, 'no_result')

  plan.statusBody = { status: 'completed', images: [{ url: 'https://cdn.example.com/1.jpg' }], audios: [{ url: 'https://cdn.example.com/a.wav' }] }
  plan.status = [{ status: 500 }, { status: 404 }, { status: 429 }, { status: 200, body: { status: 'queued' } }]
  const r = await provider.create(job('t-flaky'))
  assert.equal(r.outcome, 'completed')
  assert.deepEqual(r.urls, ['https://cdn.example.com/1.jpg', 'https://cdn.example.com/a.wav'])
})

test('unfinished in time is timed_out; fetchById picks it up; findLanded is nothing', async () => {
  plan.statusBody = { status: 'in_progress' }
  const slow = quick({ waitMs: 40 })
  const r = await slow.create(job('s1'))
  assert.equal(r.outcome, 'timed_out')
  assert.equal(r.id, 'req-1')
  assert.ok(await slow.pending('s1'))
  plan.statusBody = null
  assert.equal((await provider.fetchById('req-1', { cfg: CFG })).outcome, 'completed')
  assert.equal(await provider.findLanded({ model: 'seedance_2_5', prompt: 'a lake' }), null)
  // Only the base this process was given, never the status_url of the answer.
  assert.ok(calls.every((c) => c.headers.host === new URL(base).host))
})

test('estimate: same body with placeholders, nothing uploaded', async () => {
  const r = await provider.estimate('seedance_2_5', { prompt: '<<<image_1>>>', duration: 5, image_references: [png, jpg] }, { entry })
  assert.deepEqual(r.amount, { unit: 'usd', value: 0.094 })
  assert.equal(r.error, null)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].route, `estimate/${REFS}`)
  assert.deepEqual(calls[0].body, { prompt: '@Image1', duration: 5, image_urls: ['https://example.com/reference-1.jpg', 'https://example.com/reference-2.jpg'] })
  plan.estimate = [{ status: 401, detail: AUTH }]
  const bad = await provider.estimate('seedance_2_5', { prompt: 'x' }, { entry })
  assert.equal(bad.amount, null)
  assert.equal(bad.error, 'the Higgsfield API key was not accepted')
  noKey(bad)
  assert.match((await provider.estimate('nano_banana_pro', { prompt: 'x' }, {})).error, /switch to CLI/)
})

const LIST_WITH_VIDEO = 'Standard self-serve rates in USD per second of generated video.\n\n- Without video input: 480p: $0.1177; 720p: $0.2647; 1080p: $0.6518, 4K: $1.1052.\n- With video input: 480p: $0.1387; 720p: $0.3264; 1080p: $0.7858, 4K: $1.2309.\n\nTotal price = selected rate x output duration in seconds. Image or audio references alone use the rate without video input.'
const LIST_TEXT_ONLY = 'Standard self-serve rates in USD per video second: 480p: $0.1177; 720p: $0.2647; 1080p: $0.6518, 4K: $1.1052. Total price = selected rate x output duration in seconds.'

test('estimate: a price list in words is rate x seconds, and never a guess', async () => {
  plan.estimateBody = { type: 'description', pricing_description: LIST_WITH_VIDEO }
  const draft = await provider.estimate('seedance_2_5', { prompt: 'x', duration: 30, resolution: '480p', image_references: [png] }, { entry })
  assert.equal(draft.error, null)
  assert.deepEqual(draft.amount, { unit: 'usd', value: 3.531 })
  const final = await provider.estimate('seedance_2_5', { prompt: 'x', duration: 15, resolution: '1080p', image_references: [png] }, { entry })
  assert.deepEqual(final.amount, { unit: 'usd', value: 9.777 })
  plan.estimateBody = { type: 'description', pricing_description: LIST_TEXT_ONLY }
  assert.deepEqual((await provider.estimate('seedance_2_5', { prompt: 'x', duration: 15, resolution: '720p' }, { entry })).amount, { unit: 'usd', value: 3.9705 })
  // No rate for the resolution, or no list at all: unpriced, never invented.
  assert.equal((await provider.estimate('seedance_2_5', { prompt: 'x', duration: 15, resolution: '240p' }, { entry })).amount, null)
  plan.estimateBody = { type: 'description', pricing_description: 'Contact sales.' }
  assert.match((await provider.estimate('seedance_2_5', { prompt: 'x', duration: 15, resolution: '480p' }, { entry })).error, /dollar figure/)
  plan.estimateBody = null
})

const DRAFTS = JSON.parse(fs.readFileSync(new URL('./API_CATALOG.json', import.meta.url), 'utf8')).models.seedance_2_5
const FINISH = { prompt: 'a lake', duration: 10, resolution: '1080p', aspect_ratio: '16:9', generate_audio: true, draft: false, draft_job_id: '01a2bc3a-faa8-7031-aaf9-7a2fabe23bc2', image_references: [png] }

test('a draft says draft: true; finishing one sends only its id and the resolution, and uploads nothing', async () => {
  await provider.create({ jobId: 'J-D1', model: 'seedance_2_5', params: { prompt: 'a lake', duration: 10, resolution: '480p', draft: true }, entry: DRAFTS, cfg: CFG })
  await provider.create({ jobId: 'J-D2', model: 'seedance_2_5', params: FINISH, entry: DRAFTS, cfg: CFG })
  const sent = calls.filter((c) => c.method === 'POST' && c.route.startsWith('bytedance/'))
  assert.equal(sent[0].route, 'bytedance/seedance-2.5/text-to-video')
  assert.equal(sent[0].body.draft, true)
  assert.equal(sent[1].route, 'bytedance/seedance-2.5/finalize-draft')
  assert.deepEqual(sent[1].body, { draft_id: FINISH.draft_job_id, resolution: '1080p' })
  assert.equal(calls.filter((c) => c.route.startsWith('files/')).length, 0)
})

test('a finish is never turned into a generation by a catalogue without the endpoint', async () => {
  const r = await provider.create({ jobId: 'J-D3', model: 'seedance_2_5', params: FINISH, entry: { ...DRAFTS, api: { ...DRAFTS.api, finalize: undefined } }, cfg: CFG })
  assert.equal(r.outcome, 'failed')
  assert.equal(calls.filter((c) => c.method === 'POST').length, 0)
})

test('pricing a finish: its own answer in either wording, else the documented same rate; a refused draft has no price', async () => {
  plan.estimateBody = { type: 'description', pricing_description: 'Rate in USD per second of the draft: $0.6518 (1080p).' }
  assert.equal((await provider.estimate('seedance_2_5', FINISH, { entry: DRAFTS })).amount.value, 6.518)
  assert.equal(calls.at(-1).route, 'estimate/bytedance/seedance-2.5/finalize-draft')
  plan.estimateBody = { type: 'description', pricing_description: 'See the pricing page.' }
  assert.equal((await provider.estimate('seedance_2_5', FINISH, { entry: DRAFTS })).amount, null)
  assert.equal(calls.at(-1).route, 'estimate/bytedance/seedance-2.5/reference-to-video')
  plan.estimateBody = null
  plan.estimate = [{ status: 400, detail: 'Completed Seedance 2.5 draft not found' }]
  const gone = await provider.estimate('seedance_2_5', FINISH, { entry: DRAFTS })
  assert.equal(gone.amount, null)
  assert.match(gone.error, /draft not found/)
})

test('priceFromDescription: video input uses the dearer list; audio and images do not', () => {
  assert.equal(priceFromDescription(LIST_WITH_VIDEO, { duration: 10, resolution: '1080p', video_references: ['v.mp4'] }), 7.858)
  assert.equal(priceFromDescription(LIST_WITH_VIDEO, { duration: 10, resolution: '1080p', audio_references: ['a.wav'] }), 6.518)
  assert.equal(priceFromDescription(LIST_WITH_VIDEO, { duration: 2, resolution: '4k' }), 2.2104)
  assert.ok(Number.isNaN(priceFromDescription(LIST_WITH_VIDEO, { resolution: '480p' })), 'no duration')
  assert.ok(Number.isNaN(priceFromDescription('', { duration: 5, resolution: '480p' })))
})

test('ready and account', async () => {
  assert.deepEqual(await provider.ready(), { ok: true, reason: null })
  await provider.ready()
  assert.equal(calls.length, 1, 'a good answer is cached')
  assert.deepEqual(await provider.account(), { ok: true, provider: 'api', label: 'API key', plan: null, credits: null })
  const other = quick()
  plan.readyStatus = 401
  assert.deepEqual(await other.ready(), { ok: false, reason: 'the Higgsfield API key was not accepted' })
  plan.readyStatus = 404
  assert.equal((await other.ready()).ok, true, 'a bad answer is not cached')
  delete process.env.HF_API_SECRET
  assert.deepEqual(await quick().account(), {
    ok: false, provider: 'api', reason: 'no Higgsfield API key is set: add HF_API_KEY and HF_API_SECRET to 10_PANEL/.env.local',
  })
})

test('a base off this computer, or a sandbox without one, is blocked and nothing is sent', async () => {
  let touched = 0
  const guarded = quick({ fetch: () => { touched++; throw new Error('must not be called') } })
  const check = async () => {
    assert.equal((await guarded.create(job('b1'))).outcome, 'blocked')
    assert.equal((await guarded.ready()).ok, false)
    assert.equal((await guarded.estimate('seedance_2_5', { prompt: 'x' }, { entry })).amount, null)
    assert.equal((await guarded.fetchById('req-1', { cfg: CFG })).outcome, 'blocked')
  }
  for (const bad of ['https://evil.example', 'http://127.0.0.1.evil.example', 'http://localhost@evil.example', 'http://10.0.0.5:80', 'ftp://localhost', 'nonsense']) {
    process.env.SHM_HIGGSFIELD_API_BASE = bad
    await check()
  }
  delete process.env.SHM_HIGGSFIELD_API_BASE
  process.env.SHM_HIGGSFIELD_JS = path.join(TMP, 'fake-cli.js')
  await check()
  assert.equal(touched, 0)
  assert.equal(fs.existsSync(recordPath('b1')), false)
})

test('the key is in no thrown error, reason or record', async () => {
  const leaky = quick({ fetch: (_u, init) => { throw new Error(`boom ${init.headers.Authorization}`) } })
  const r = await leaky.create(job('l1'))
  assert.equal(r.outcome, 'unsure')
  noKey(r)
  noKey((await leaky.ready()).reason)
  noKey((await leaky.estimate('seedance_2_5', { prompt: 'x' }, { entry })).error)
  noKey(await leaky.fetchById('req-9', { cfg: { api: { waitTimeout: '1ms' } } }))
  noKey(fs.readFileSync(recordPath('l1'), 'utf8'))
  process.env.HF_API_SECRET = `${SECRET}\nX`
  const odd = await quick().create(job('l2'))
  assert.equal(odd.outcome, 'blocked')
  noKey(odd)
})

test('two overlapping creates of one job make one purchase', async () => {
  const both = await Promise.all([provider.create(job('o1')), quick().create(job('o1'))])
  assert.deepEqual(both.map((r) => r.outcome).sort(), ['completed', 'unsure'])
  assert.equal(posts().length, 1)
  assert.equal(made.size, 1)
  assert.equal((await provider.pending('o1')).state, 'accepted')
  // The claim is let go: the same job is then only polled.
  assert.equal((await provider.create(job('o1'))).outcome, 'completed')
  assert.equal(posts().length, 1)
})

test('a call that read the record before an overlapping refusal deleted it sends nothing', async (t) => {
  const gate = () => { let open; const wait = new Promise((r) => { open = r }); return { wait, open } }
  const posting = gate()
  const refuse = gate()
  const read = gate()
  const resume = gate()
  plan.submit = [{ status: 429 }]
  const first = quick({ fetch: async (url, init) => {
    posting.open()
    await refuse.wait
    return fetch(url, init)
  } }).create(job('o2'))
  await posting.wait

  // Hold the second call's first look at the record until the first has been refused.
  const readFile = fs.promises.readFile
  let held = false
  t.mock.method(fs.promises, 'readFile', async (file, ...rest) => {
    const text = await readFile(file, ...rest)
    if (!held && String(file) === recordPath('o2')) {
      held = true
      read.open()
      await resume.wait
    }
    return text
  })
  const second = provider.create(job('o2'))
  await read.wait
  refuse.open()
  assert.equal((await first).outcome, 'at_limit')
  resume.open()
  assert.equal((await second).outcome, 'unsure')
  assert.equal(posts().length, 1)
  assert.equal(await provider.pending('o2'), null)
})

test('a record another process wrote meanwhile is never written over: joined or unsure, no POST', async () => {
  const params = { prompt: 'p', image_references: [png] }
  const theirs = (jobId, more) => ({ jobId, key: 'their-key', endpoint: REFS, body: { prompt: 'p' }, createdAt: 'x', ...more })
  const cases = [
    ['x1', { state: 'submitting', requestId: null }, 'unsure'],
    ['x2', { state: 'accepted', requestId: 'req-77' }, 'completed'],
  ]
  for (const [jobId, more, outcome] of cases) {
    calls = []
    fs.rmSync(path.join(ROOT, '00_PROJECT/queue/api'), { recursive: true, force: true })
    const late = quick({ fetch: (url, init) => {
      // It appears while this call is still uploading.
      if (String(url).endsWith('files/generate-upload-url')) {
        fs.mkdirSync(path.dirname(recordPath(jobId)), { recursive: true })
        fs.writeFileSync(recordPath(jobId), JSON.stringify(theirs(jobId, more)))
      }
      return fetch(url, init)
    } })
    const r = await late.create(job(jobId, params))
    assert.equal(r.outcome, outcome)
    assert.equal(posts().length, 0)
    assert.equal((await late.pending(jobId)).key, 'their-key')
    assert.deepEqual(fs.readdirSync(path.dirname(recordPath(jobId))).filter((f) => f.endsWith('.tmp')), [])
  }
})

test('403 says funds or key; the server code picks which, on submit, poll and ready', async () => {
  const codes = [['api_key_disabled', /key is disabled/], ['api_key_expired', /key has expired/]]
  for (const [code, rx] of codes) {
    plan.submit = [{ status: 403, body: { code, detail: 'no' } }]
    assert.match((await provider.create(job(`c-${code}`))).reason, rx)
    plan.status = [{ status: 403, body: { detail: { code, message: 'no' } } }]
    const polled = await provider.fetchById('req-1', { cfg: CFG })
    assert.equal(polled.outcome, 'blocked')
    assert.match(polled.reason, rx)
    plan.readyStatus = 403
    assert.match((await quick().ready()).reason, /not enough funds, or the key is disabled or expired/)
  }
})

test('detail.message is read, and the key is scrubbed before the text is cut', async () => {
  plan.submit = [{ status: 400, detail: { code: 'x', message: 'the prompt is too long' } }]
  assert.match((await provider.create(job('m1'))).reason, /HTTP 400\): the prompt is too long$/)
  // The cut falls inside the secret.
  plan.submit = [{ status: 400, detail: 'x'.repeat(290) + SECRET }]
  const r = await provider.create(job('m2'))
  assert.ok(!r.reason.includes(SECRET.slice(0, 8)), r.reason)
  assert.match(r.reason, /x\[hidden\]/)
})

test('an upload made for one API base is not reused for another', async () => {
  const params = { prompt: 'p', image_references: [png] }
  await provider.create(job('b-one', params))
  calls = []
  process.env.SHM_HIGGSFIELD_API_BASE = base.replace('127.0.0.1', 'localhost')
  // The listener is IPv4 only, so send the other name's calls to it.
  const other = quick({ fetch: (url, init) => fetch(String(url).replace('//localhost', '//127.0.0.1'), init) })
  assert.equal((await other.create(job('b-two', params))).outcome, 'completed')
  assert.equal(calls.filter((c) => c.method === 'PUT').length, 1)
})

test('a replay puts back a record another process removed: before each POST and when it ends unsure', async () => {
  plan.submit = ['drop', 'drop', 'drop']
  assert.equal((await provider.create(job('o3'))).outcome, 'unsure')
  const { key } = await provider.pending('o3')

  const onDisk = []
  const robbed = quick({ fetch: (url, init) => {
    onDisk.push(fs.existsSync(recordPath('o3')))
    fs.rmSync(recordPath('o3'), { force: true })
    return fetch(url, init)
  } })
  plan.submit = ['drop', 'drop', 'drop']
  assert.equal((await robbed.create(job('o3'))).outcome, 'unsure')
  assert.deepEqual(onDisk, [true, true, true])
  assert.equal((await provider.pending('o3')).key, key)
})

test('a refusal does not delete a record that was accepted meanwhile', async () => {
  plan.submit = [{ status: 429 }]
  const beaten = quick({ fetch: (url, init) => {
    const record = JSON.parse(fs.readFileSync(recordPath('o4'), 'utf8'))
    fs.writeFileSync(recordPath('o4'), JSON.stringify({ ...record, state: 'accepted', requestId: 'req-55' }))
    return fetch(url, init)
  } })
  assert.equal((await beaten.create(job('o4'))).outcome, 'at_limit')
  assert.equal((await provider.pending('o4')).requestId, 'req-55')
})

