// The fake Higgsfield API has to refuse what the real one refuses: everything
// built on the API provider is only checked against it.
import { after, before, beforeEach, test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { CALL_LOG, startStubApi } from '../scripts/stub-api.mjs'

const SECRET = 'sekret-value-123'
const AUTH = `Key test-id:${SECRET}`
const T2V = '/bytedance/seedance-2.5/text-to-video'
const R2V = '/bytedance/seedance-2.5/reference-to-video'
const GROK = '/xai/grok-imagine-image-2.0'
const ZERO = '00000000-0000-4000-8000-000000000000'

let dir
let stub
before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stub-test-'))
  stub = await startStubApi({ dir })
})
after(async () => {
  await stub.close()
  fs.rmSync(dir, { recursive: true, force: true })
})
beforeEach(() => {
  for (const f of fs.readdirSync(dir)) if (/^(fail|drop|slow|result|no-output)/.test(f)) fs.rmSync(path.join(dir, f))
})

const on = (name, words = '') => fs.writeFileSync(path.join(dir, name), words)
const off = (name) => fs.rmSync(path.join(dir, name), { force: true })

async function api(method, route, body, headers = {}, base = stub.url) {
  const res = await fetch(base + route, {
    method,
    headers: { authorization: AUTH, ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const text = await res.text()
  return { status: res.status, headers: res.headers, body: text ? JSON.parse(text) : null }
}
const submit = (route, body, key = randomUUID()) => api('POST', route, body, { 'idempotency-key': key })
const statusOf = (id) => api('GET', `/requests/${id}/status`)

async function upload(contentType = 'image/png', bytes = Buffer.from('bytes')) {
  const made = await api('POST', '/files/generate-upload-url', { content_type: contentType })
  assert.equal(made.status, 200)
  const put = await fetch(made.body.upload_url, { method: 'PUT', headers: made.body.upload_headers, body: bytes })
  assert.equal(put.status, 200)
  return made.body
}

test('a key is required, and is never written down', async () => {
  for (const authorization of ['', 'Bearer abc', 'Key only-one-part']) {
    assert.equal((await api('GET', `/requests/${ZERO}/status`, undefined, { authorization })).status, 401)
  }
  // The key check the provider makes: 404 means accepted.
  const known = await api('GET', `/requests/${ZERO}/status`)
  assert.equal(known.status, 404)
  assert.ok(known.headers.get('x-correlation-id'))
  on('fail-401')
  assert.equal((await api('GET', `/requests/${ZERO}/status`)).status, 401)
  off('fail-401')

  await submit(T2V, { prompt: `leaked ${SECRET}` })
  const written = fs.readFileSync(path.join(dir, CALL_LOG), 'utf8')
  assert.ok(!written.includes(SECRET))
  assert.ok(!JSON.stringify(stub.calls).includes(SECRET))
  assert.equal(stub.calls.at(-1).headers.authorization, 'Key REDACTED')
})

test('a video goes from submission to a downloadable file', async () => {
  const sent = await submit(T2V, { prompt: 'a sea', duration: 4, resolution: '480p' })
  assert.equal(sent.status, 200)
  assert.equal(sent.body.status, 'queued')
  const done = await statusOf(sent.body.request_id)
  assert.equal(done.body.status, 'completed')
  assert.ok(done.body.expires_at)
  const file = await fetch(done.body.video.url)
  assert.equal(file.headers.get('content-type'), 'video/mp4')
  assert.equal(Buffer.from(await file.arrayBuffer()).subarray(4, 8).toString(), 'ftyp')

  const picture = await submit(GROK, { prompt: 'a vase' })
  const { images } = (await statusOf(picture.body.request_id)).body
  const png = Buffer.from(await (await fetch(images[0].url)).arrayBuffer())
  assert.equal(png.subarray(1, 4).toString(), 'PNG')
})

test('upload, then use the file as a reference', async () => {
  const made = await upload('image/png', Buffer.from('not really a png'))
  assert.equal(await (await fetch(made.public_url)).text(), 'not really a png')
  assert.equal((await submit(R2V, { prompt: '@Image1 walks', image_urls: [made.public_url] })).status, 200)

  const sound = await upload('audio/wav')
  const wrongKind = await submit(R2V, { image_urls: [sound.public_url] })
  assert.equal(wrongKind.status, 422)

  // A URL handed out but never uploaded to cannot be fetched.
  const empty = (await api('POST', '/files/generate-upload-url', { content_type: 'image/png' })).body
  assert.equal((await submit(R2V, { image_urls: [empty.public_url] })).status, 422)
  assert.equal((await api('POST', '/files/generate-upload-url', { content_type: 'audio/mpeg' })).status, 422)
})

test('the upload PUT is refused with credentials or a missing header', async () => {
  const made = (await api('POST', '/files/generate-upload-url', { content_type: 'image/png' })).body
  const put = (headers) => fetch(made.upload_url, { method: 'PUT', headers, body: 'x' })
  assert.equal((await put({ ...made.upload_headers, authorization: AUTH })).status, 400)
  assert.equal(stub.calls.at(-1).violation, 'upload-carried-authorization')
  assert.equal((await put({ 'content-type': 'image/png' })).status, 403)
  assert.equal((await put(made.upload_headers)).status, 200)
})

test('bodies are checked as strictly as the real schemas', async () => {
  const https = (n) => Array.from({ length: n }, (_, i) => `https://example.com/${i}.jpg`)
  const refused = [
    [T2V, {}], [T2V, { prompt: '  ' }], [T2V, { prompt: 'x', sound: 'on' }], [T2V, { prompt: 'x', resolution: '8k' }],
    [T2V, { prompt: 'x', duration: 31 }], [T2V, { prompt: 'x', duration: '5' }], [T2V, { prompt: 'x', generate_audio: 'true' }],
    [T2V, { prompt: 'x', image_urls: https(1) }],
    [R2V, { prompt: 'x' }], [R2V, { image_urls: [] }], [R2V, { image_urls: https(31) }],
    [R2V, { image_urls: https(30), video_urls: https(10), audio_urls: https(11) }],
    [R2V, { image_urls: ['http://example.com/a.jpg'] }], [R2V, { image_urls: ['C:/a.jpg'] }],
    [R2V, { image_urls: https(1), output_format: 'mp4' }],
    ['/bytedance/seedance-2.0/text-to-video', { prompt: 'x', duration: 16 }],
    ['/bytedance/seedance-2.0/reference-to-video', { audio_urls: https(1) }],
    [GROK, { prompt: 'x', quality: 'high' }], [GROK, { prompt: 'x', image_urls: https(11) }],
    ['/meta/muse-image-2.0/edit', { prompt: 'x' }],
  ]
  for (const [route, body] of refused) {
    const answer = await submit(route, body)
    assert.equal(answer.status, 422, `${route} ${JSON.stringify(body).slice(0, 80)}`)
    assert.ok(Array.isArray(answer.body.detail) && answer.body.detail[0].msg)
    assert.equal((await api('POST', `/estimate${route}`, body)).status, 422)
  }
  const taken = [
    [R2V, { audio_urls: https(1) }], [R2V, { image_urls: https(30) }], [GROK, { prompt: 'x', image_urls: [] }],
    ['/bytedance/seedance-2.0/text-to-video', { prompt: 'x', resolution: '4k', duration: 15 }],
    [T2V, { prompt: 'x', resolution: '4k', duration: 15 }],
    ['/meta/muse-image-2.0/edit', { prompt: 'x', image_urls: https(1) }],
    ['/meta/muse-image-2.0/text-to-image', { prompt: 'x', aspect_ratio: '21:9' }],
  ]
  for (const [route, body] of taken) assert.equal((await submit(route, body)).status, 200, `${route} ${JSON.stringify(body).slice(0, 80)}`)
  assert.equal((await submit('/nobody/no-model', { prompt: 'x' })).status, 404)
})

test('the estimate follows model, resolution and length', async () => {
  const usd = async (route, body) => (await api('POST', `/estimate${route}`, body)).body.usd
  assert.equal(await usd(T2V, { prompt: 'x', resolution: '480p', duration: 15 }), '1.050')
  assert.equal(await usd(T2V, { prompt: 'x', resolution: '1080p', duration: 15 }), '5.100')
  assert.equal(await usd(GROK, { prompt: 'x', resolution: '2k' }), '0.100')
  assert.equal(await usd('/meta/muse-image-2.0/text-to-image', { prompt: 'x' }), '0.010')
})

test('one Idempotency-Key makes one request', async () => {
  const key = randomUUID()
  const first = await submit(GROK, { prompt: 'x', resolution: '1k' }, key)
  // Field order does not matter, and a full queue does not refuse a replay.
  on('fail-429')
  const again = await submit(GROK, { resolution: '1k', prompt: 'x' }, key)
  assert.equal(again.body.request_id, first.body.request_id)
  assert.equal(stub.calls.at(-1).replay, true)
  off('fail-429')
  const other = await submit(GROK, { prompt: 'y', resolution: '1k' }, key)
  assert.equal(other.status, 422)
  assert.match(other.body.detail, /Idempotency-Key was already used/)
  assert.equal((await submit(T2V, { prompt: 'x' }, key)).status, 422)
  // A refused submission does not use up its key.
  const spare = randomUUID()
  assert.equal((await submit(GROK, {}, spare)).status, 422)
  assert.equal((await submit(GROK, { prompt: 'x' }, spare)).status, 200)
})

test('refusals before acceptance', async () => {
  for (const status of [403, 423, 503]) {
    on(`fail-${status}`)
    assert.equal((await submit(GROK, { prompt: 'x' })).status, status)
    off(`fail-${status}`)
  }
  on('fail-429', '2 once')
  const full = await submit(GROK, { prompt: 'x' })
  assert.equal(full.status, 429)
  assert.equal(full.headers.get('retry-after'), '2')
  assert.equal(full.body.detail.code, 'account_queue_full')
  assert.equal((await submit(GROK, { prompt: 'x' })).status, 200, '"once" removes the switch')
})

test('accepted but the answer is lost: the same key finds it again', async () => {
  for (const name of ['drop-response', 'fail-500-after-accept']) {
    const key = randomUUID()
    on(name)
    const attempt = submit(GROK, { prompt: name }, key)
    if (name === 'drop-response') await assert.rejects(attempt)
    else assert.equal((await attempt).status, 500)
    const accepted = stub.calls.at(-1).requestId
    off(name)
    assert.equal((await submit(GROK, { prompt: name }, key)).body.request_id, accepted)
  }
})

test('how a request can end, and it stays ended', async () => {
  const run = async (name) => {
    if (name) on(name)
    const { request_id: id } = (await submit(GROK, { prompt: 'x' })).body
    const body = (await statusOf(id)).body
    if (name) off(name)
    return { id, body }
  }
  assert.equal((await run('result-nsfw')).body.status, 'nsfw')
  const failed = await run('result-failed')
  assert.equal(failed.body.status, 'failed')
  assert.equal(failed.body.error, 'Generation failed')
  assert.equal((await statusOf(failed.id)).body.status, 'failed')
  const nothing = await run('no-output')
  assert.equal(nothing.body.status, 'completed')
  assert.equal(nothing.body.images, undefined)

  on('slow')
  const { request_id: id } = (await submit(GROK, { prompt: 'x' })).body
  assert.equal((await statusOf(id)).body.status, 'in_progress')
  assert.equal((await api('POST', `/requests/${id}/cancel`)).status, 400)
  off('slow')
  assert.equal((await statusOf(id)).body.status, 'completed')
})

test('"once" on slow holds back one status check', async () => {
  const sent = await submit(GROK, { prompt: 'x' })
  on('slow', 'once')
  assert.equal((await statusOf(sent.body.request_id)).body.status, 'in_progress')
  assert.equal((await statusOf(sent.body.request_id)).body.status, 'completed')
})

test('a path that cannot be read is still recorded', async () => {
  const status = await new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port: new URL(stub.url).port, path: '//' }, (res) => { res.resume(); resolve(res.statusCode) }).on('error', reject)
  })
  assert.equal(status, 400)
  assert.equal(stub.calls.at(-1).path, '//')
  assert.equal(stub.calls.at(-1).status, 400)
})

test('a queued request can be cancelled, and a given file is served', async () => {
  const file = path.join(dir, 'given.jpg')
  fs.writeFileSync(file, 'my picture')
  const waiting = await startStubApi({ dir: fs.mkdtempSync(path.join(dir, 'w-')), delayMs: 60_000 })
  const quick = await startStubApi({ dir: fs.mkdtempSync(path.join(dir, 'q-')), image: file })
  try {
    const call = (s, method, route, body) => api(method, route, body, {}, s.url)
    const { request_id: id } = (await call(waiting, 'POST', GROK, { prompt: 'x' })).body
    assert.equal((await call(waiting, 'GET', `/requests/${id}/status`)).body.status, 'queued')
    assert.equal((await call(waiting, 'POST', `/requests/${id}/cancel`)).status, 202)
    assert.equal((await call(waiting, 'GET', `/requests/${id}/status`)).body.status, 'canceled')

    const made = (await call(quick, 'POST', GROK, { prompt: 'x' })).body.request_id
    const { url } = (await call(quick, 'GET', `/requests/${made}/status`)).body.images[0]
    assert.match(url, /\.jpg$/)
    assert.equal(await (await fetch(url)).text(), 'my picture')
  } finally {
    await waiting.close()
    await quick.close()
  }
})

test('run by hand it listens on the loopback address and says where', async () => {
  const script = fileURLToPath(new URL('../scripts/stub-api.mjs', import.meta.url))
  const child = spawn(process.execPath, [script, '0'], { env: { ...process.env, STUB_DIR: path.join(dir, 'cli') } })
  try {
    const line = await new Promise((resolve, reject) => {
      child.stdout.once('data', (d) => resolve(String(d)))
      child.once('exit', (code) => reject(new Error(`stub exited ${code}`)))
    })
    assert.match(line, /http:\/\/127\.0\.0\.1:\d+/)
  } finally {
    child.kill()
  }
})
