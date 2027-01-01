#!/usr/bin/env node
/**
 * Stand-in for the Higgsfield API, used ONLY in tests and sandboxes
 * (SHM_HIGGSFIELD_API_BASE). Spends nothing and listens on 127.0.0.1 only.
 *
 *   node scripts/stub-api.mjs [port]            (STUB_DIR, STUB_DELAY_MS, STUB_IMAGE, STUB_VIDEO)
 *   startStubApi({ port: 0, dir })  ->  { url, calls, log, dir, close }
 *
 * It follows the public docs (docs.higgsfield.ai, read 2026-12-25) and is as
 * strict as the schemas there, so a body the real API would refuse is refused
 * here: unknown or missing fields, wrong values, too many references and a
 * reference that is neither https nor one of its own uploads are all 422.
 *
 * PRICES ARE INVENTED. Only Muse's $0.01 per image is from the docs. They vary
 * with model, resolution and duration so that money code has something to add up:
 *   Seedance 2.5, per second: 480p 0.07, 720p 0.15, 1080p 0.34, 4k 0.70
 *   Seedance 2.0, per second: 480p 0.06, 720p 0.12, 1080p 0.28, 4k 0.60
 *   Grok Image 2.0, per image: low 0.02, medium 0.05; 2k is twice that
 *   Muse Image 2.0, per image: 0.01
 * A missing duration, resolution or quality takes the endpoint's documented default.
 *
 * Every call is kept in `calls` and appended to <dir>/stub-api-calls.jsonl, with
 * the key replaced by REDACTED.
 *
 * Requests, Idempotency-Keys and upload signatures live in memory: restarting it
 * forgets them (a poll then gets 404, a replayed key makes a new request).
 * Uploaded files and the call log stay in <dir>.
 *
 * Failure switches are files in <dir>, looked for on every request so a running
 * worker picks them up. A switch stays until the file is removed; write "once"
 * into it to have it remove itself after it has acted once.
 *   fail-401              every authenticated call: 401
 *   fail-403 / 423 / 503  a submission: refused, nothing made
 *   fail-429              a submission: 429; a number in the file is Retry-After in seconds (default 30)
 *   drop-response         a submission is accepted, then the socket is destroyed
 *   fail-500-after-accept a submission is accepted, then answered 500
 *   fail-result           finished files answer 503
 *   slow                  requests stay in_progress (and cannot be cancelled);
 *                         "once" holds back a single status check
 *   result-nsfw, result-failed, no-output   how a request that finishes meanwhile ends
 */
import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { pathToFileURL } from 'node:url'

export const CALL_LOG = 'stub-api-calls.jsonl'

// ---------------------------------------------------------------- schemas ----

const str = (extra = {}) => ({ type: 'string', ...extra })
const prompt = str({ min: 1 })
const uri = (media) => ({ type: 'uri', media })
const uris = (media, max, min = 1) => ({ type: 'uris', media, max, min })
const oneOf = (values, def) => ({ type: 'enum', values: values.split(' '), def })
const bool = { type: 'boolean' }
const duration = (max) => ({ type: 'integer', min: 4, max, def: 5 })

const VIDEO_ASPECTS = oneOf('16:9 4:3 1:1 3:4 9:16 21:9', '16:9')
const BITRATE = oneOf('standard high', 'high')
const MUSE_ASPECTS = oneOf('auto 1:1 16:9 9:16 4:3 3:4 3:2 2:3 4:5 5:4 21:9', '9:16')
const RATES = {
  'seedance-2.5': { '480p': 0.07, '720p': 0.15, '1080p': 0.34, '4k': 0.7 },
  'seedance-2.0': { '480p': 0.06, '720p': 0.12, '1080p': 0.28, '4k': 0.6 },
}

function seedance(version, { maxSeconds, resolutions, images, clips, audios, total, extra = {} }) {
  const common = { duration: duration(maxSeconds), resolution: oneOf(resolutions, '720p'), generate_audio: bool, ...extra }
  const price = (b) => (b.duration ?? 5) * RATES[`seedance-${version}`][b.resolution ?? '720p']
  const base = `/bytedance/seedance-${version}`
  return {
    [`${base}/text-to-video`]: {
      output: 'video', price, required: ['prompt'],
      fields: { prompt, aspect_ratio: VIDEO_ASPECTS, ...common, ...(version === '2.5' ? { output_format: oneOf('mp4 mov', 'mp4') } : {}) },
    },
    [`${base}/image-to-video`]: {
      output: 'video', price, required: ['image_url'],
      fields: { prompt, image_url: uri('image'), end_image_url: uri('image'), ...common },
    },
    [`${base}/reference-to-video`]: {
      output: 'video', price, required: [], total,
      // 2.0 does not accept sound on its own; 2.5 does.
      anyOf: version === '2.5' ? ['image_urls', 'video_urls', 'audio_urls'] : ['image_urls', 'video_urls'],
      fields: {
        prompt, aspect_ratio: VIDEO_ASPECTS, ...common,
        image_urls: uris('image', images), video_urls: uris('video', clips), audio_urls: uris('audio', audios),
      },
    },
  }
}

const muse = (required, extra = {}) => ({
  output: 'images', required, price: () => 0.01,
  fields: { prompt: str({ min: 1, max: 600000 }), resolution: oneOf('1k 2k', '2k'), aspect_ratio: MUSE_ASPECTS, ...extra },
})

export const ENDPOINTS = {
  ...seedance('2.5', { maxSeconds: 30, resolutions: '480p 720p 1080p 4k', images: 30, clips: 10, audios: 10, total: 50, extra: { bitrate_mode: BITRATE, draft: bool } }),
  '/bytedance/seedance-2.5/finalize-draft': {
    output: 'video', required: ['draft_id'], finishes: true, price: () => 0,
    fields: { draft_id: str({ min: 36, max: 36 }), resolution: oneOf('1080p 4k', '1080p'), bitrate_mode: BITRATE },
  },
  ...seedance('2.0', { maxSeconds: 15, resolutions: '480p 720p 1080p 4k', images: 9, clips: 3, audios: 3 }),
  '/xai/grok-imagine-image-2.0': {
    output: 'images', required: ['prompt'],
    price: (b) => ((b.quality ?? 'medium') === 'low' ? 0.02 : 0.05) * (b.resolution === '2k' ? 2 : 1),
    fields: {
      prompt: str(), quality: oneOf('low medium', 'medium'), resolution: oneOf('1k 2k', '1k'),
      aspect_ratio: oneOf('auto 1:1 1:2 2:1 3:2 2:3 4:3 3:4 16:9 9:16', 'auto'), image_urls: uris('image', 10, 0),
    },
  },
  '/meta/muse-image-2.0/text-to-image': muse(['prompt']),
  '/meta/muse-image-2.0/edit': muse(['prompt', 'image_urls'], { image_urls: uris('image', 10) }),
}

const UPLOAD_TYPES = {
  'image/jpeg': 'jpeg', 'image/jpg': 'jpg', 'image/png': 'png', 'image/webp': 'webp',
  'image/gif': 'gif', 'audio/wav': 'wav', 'audio/x-wav': 'wav', 'video/mp4': 'mp4',
}
const MIME = {
  jpeg: 'image/jpeg', jpg: 'image/jpeg', png: 'image/png', webp: 'image/webp',
  gif: 'image/gif', wav: 'audio/wav', mp4: 'video/mp4', mov: 'video/quicktime',
}

/** FastAPI's 422 list, or [] when the body is one the endpoint would take. */
export function validate(endpoint, body, ownUpload = () => null) {
  const bad = (field, msg, type = 'value_error') => ({ loc: field ? ['body', field] : ['body'], msg, type })
  if (!body || typeof body !== 'object' || Array.isArray(body)) return [bad(null, 'Input should be a valid JSON object', 'model_type')]
  const errors = []

  const checkUri = (field, value, media) => {
    if (typeof value !== 'string') return errors.push(bad(field, 'Input should be a valid URL', 'url_type'))
    const own = ownUpload(value)
    if (own) {
      if (media && own !== media) errors.push(bad(field, `Expected a ${media} file, got ${own}`))
      return
    }
    let protocol = null
    try { protocol = new URL(value).protocol } catch { /* not a URL at all */ }
    if (protocol !== 'https:') errors.push(bad(field, 'Input should be a publicly accessible https URL', 'url_scheme'))
  }

  for (const field of endpoint.required) {
    if (body[field] === undefined) errors.push(bad(field, 'Field required', 'missing'))
  }
  for (const [field, value] of Object.entries(body)) {
    const rule = Object.hasOwn(endpoint.fields, field) ? endpoint.fields[field] : null
    if (!rule) { errors.push(bad(field, 'Extra inputs are not permitted', 'extra_forbidden')); continue }
    if (rule.type === 'string') {
      if (typeof value !== 'string') errors.push(bad(field, 'Input should be a valid string', 'string_type'))
      else if (rule.min && value.trim().length < rule.min) errors.push(bad(field, 'String should not be blank', 'string_too_short'))
      else if (rule.max && value.length > rule.max) errors.push(bad(field, 'String is too long', 'string_too_long'))
    } else if (rule.type === 'enum') {
      if (!rule.values.includes(value)) errors.push(bad(field, `Input should be one of ${rule.values.join(', ')}`, 'enum'))
    } else if (rule.type === 'boolean') {
      if (typeof value !== 'boolean') errors.push(bad(field, 'Input should be a valid boolean', 'bool_type'))
    } else if (rule.type === 'integer') {
      if (!Number.isInteger(value)) errors.push(bad(field, 'Input should be a valid integer', 'int_type'))
      else if (value < rule.min || value > rule.max) errors.push(bad(field, `Input should be from ${rule.min} to ${rule.max}`, 'out_of_range'))
    } else if (rule.type === 'uri') {
      checkUri(field, value, rule.media)
    } else if (!Array.isArray(value)) {
      errors.push(bad(field, 'Input should be a valid list', 'list_type'))
    } else {
      if (value.length < rule.min) errors.push(bad(field, `List should have at least ${rule.min} item(s)`, 'too_short'))
      if (value.length > rule.max) errors.push(bad(field, `List should have at most ${rule.max} items`, 'too_long'))
      for (const item of value) checkUri(field, item, rule.media)
    }
  }
  if (endpoint.anyOf && !endpoint.anyOf.some((f) => body[f] !== undefined)) {
    errors.push(bad(null, `Provide at least one of ${endpoint.anyOf.join(', ')}`, 'missing'))
  }
  if (endpoint.total) {
    const n = Object.entries(body).reduce((sum, [f, v]) => sum + (endpoint.fields[f]?.type === 'uris' && Array.isArray(v) ? v.length : 0), 0)
    if (n > endpoint.total) errors.push(bad(null, `At most ${endpoint.total} reference items in total`, 'too_long'))
  }
  return errors
}

// ----------------------------------------------------------------- media ----

/** A plain 64x36 PNG, made here so the repo needs no fixture file. */
function smallPng(width = 64, height = 36) {
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type), data])
    const size = Buffer.alloc(4); size.writeUInt32BE(data.length)
    const crc = Buffer.alloc(4); crc.writeUInt32BE(zlib.crc32 ? zlib.crc32(body) : crc32(body))
    return Buffer.concat([size, body, crc])
  }
  const head = Buffer.alloc(13)
  head.writeUInt32BE(width, 0); head.writeUInt32BE(height, 4)
  head.set([8, 2, 0, 0, 0], 8) // 8-bit RGB
  const row = Buffer.alloc(1 + width * 3)
  for (let x = 0; x < width; x++) row.set([40, 60, 110], 1 + x * 3)
  const pixels = Buffer.concat(Array.from({ length: height }, () => row))
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', head), chunk('IDAT', zlib.deflateSync(pixels)), chunk('IEND', Buffer.alloc(0)),
  ])
}

// zlib.crc32 arrived after Node 22.6.
function crc32(buf) {
  let c = 0xffffffff
  for (const byte of buf) {
    c ^= byte
    for (let i = 0; i < 8; i++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1))
  }
  return (c ^ 0xffffffff) >>> 0
}

// One second of navy, 64x36 H.264, so a browser can really play a sandbox result.
const SMALL_MP4 = Buffer.from('AAAAIGZ0eXBpc29tAAACAGlzb21pc28yYXZjMW1wNDEAAANfbW9vdgAAAGxtdmhkAAAAAAAAAAAAAAAAAAAD6AAAA+gAAQAAAQAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAgAAAq50cmFrAAAAXHRraGQAAAADAAAAAAAAAAAAAAABAAAAAAAAA+gAAAAAAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAABAAAAAAEAAAAAkAAAAAAAkZWR0cwAAABxlbHN0AAAAAAAAAAEAAAPoAAAQAAABAAAAAAImbWRpYQAAACBtZGhkAAAAAAAAAAAAAAAAAABAAAAAQABVxAAAAAAALWhkbHIAAAAAAAAAAHZpZGUAAAAAAAAAAAAAAABWaWRlb0hhbmRsZXIAAAAB0W1pbmYAAAAUdm1oZAAAAAEAAAAAAAAAAAAAACRkaW5mAAAAHGRyZWYAAAAAAAAAAQAAAAx1cmwgAAAAAQAAAZFzdGJsAAAAwXN0c2QAAAAAAAAAAQAAALFhdmMxAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAAAAEAAJABIAAAASAAAAAAAAAABDExhdmMgbGlieDI2NAAAAAAAAAAAAAAAAAAAAAAAAAAAGP//AAAAN2F2Y0MBZAAK/+EAGmdkAAqscgREf58BEAAAAwAQAAADAQDxIlhGAQAGaOhDjyyL/fj4AAAAABBwYXNwAAAAAQAAAAEAAAAUYnRydAAAAAAAABnAAAAAAAAAABhzdHRzAAAAAAAAAAEAAAAIAAAIAAAAABRzdHNzAAAAAAAAAAEAAAABAAAAOGN0dHMAAAAAAAAABQAAAAEAABAAAAAAAQAAQAAAAAABAAAYAAAAAAIAAAAAAAAAAwAACAAAAAAcc3RzYwAAAAAAAAABAAAAAQAAAAgAAAABAAAANHN0c3oAAAAAAAAAAAAAAAgAAALbAAAADwAAAA0AAAANAAAADQAAAA0AAAANAAAADQAAABRzdGNvAAAAAAAAAAEAAAOPAAAAPXVkdGEAAAA1bWV0YQAAAAAAAAAhaGRscgAAAAAAAAAAbWRpcmFwcGwAAAAAAAAAAAAAAAAIaWxzdAAAAAhmcmVlAAADQG1kYXQAAAKvBgX//6vcRem95tlIt5Ys2CDZI+7veDI2NCAtIGNvcmUgMTY1IHIzMjIzIDA0ODBjYjAgLSBILjI2NC9NUEVHLTQgQVZDIGNvZGVjIC0gQ29weWxlZnQgMjAwMy0yMDI1IC0gaHR0cDovL3d3dy52aWRlb2xhbi5vcmcveDI2NC5odG1sIC0gb3B0aW9uczogY2FiYWM9MSByZWY9MTYgZGVibG9jaz0xOjA6MCBhbmFseXNlPTB4MzoweDEzMyBtZT11bWggc3VibWU9MTAgcHN5PTEgcHN5X3JkPTEuMDA6MC4wMCBtaXhlZF9yZWY9MSBtZV9yYW5nZT0yNCBjaHJvbWFfbWU9MSB0cmVsbGlzPTIgOHg4ZGN0PTEgY3FtPTAgZGVhZHpvbmU9MjEsMTEgZmFzdF9wc2tpcD0xIGNocm9tYV9xcF9vZmZzZXQ9LTIgdGhyZWFkcz0xIGxvb2thaGVhZF90aHJlYWRzPTEgc2xpY2VkX3RocmVhZHM9MCBucj0wIGRlY2ltYXRlPTEgaW50ZXJsYWNlZD0wIGJsdXJheV9jb21wYXQ9MCBjb25zdHJhaW5lZF9pbnRyYT0wIGJmcmFtZXM9OCBiX3B5cmFtaWQ9MiBiX2FkYXB0PTIgYl9iaWFzPTAgZGlyZWN0PTMgd2VpZ2h0Yj0xIG9wZW5fZ29wPTAgd2VpZ2h0cD0yIGtleWludD0yNTAga2V5aW50X21pbj04IHNjZW5lY3V0PTQwIGludHJhX3JlZnJlc2g9MCByY19sb29rYWhlYWQ9NjAgcmM9Y3JmIG1idHJlZT0xIGNyZj0yMy4wIHFjb21wPTAuNjAgcXBtaW49MCBxcG1heD02OSBxcHN0ZXA9NCBpcF9yYXRpbz0xLjQwIGFxPTE6MS4wMACAAAAAJGWIgQACP/7n4/wKba7/cTSgY7WtbXcqLo1x7YozakvH3bhPgQAAAAtBmgjtiHf//qnToAAAAAlBnhBnEEP/BfUAAAAJAZ4YJoh3/wr4AAAACQGeGEaId/8K+QAAAAkBnhiNSHf/CvkAAAAJAZ4YrUh3/wr5AAAACQGeGM1Id/8K+Q==', 'base64')

// ---------------------------------------------------------------- server ----

const canonical = (v) => {
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`
  if (v && typeof v === 'object') return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(',')}}`
  return JSON.stringify(v)
}
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export async function startStubApi({
  port = 0, dir, delayMs = 0, image = process.env.STUB_IMAGE, video = process.env.STUB_VIDEO,
} = {}) {
  dir = path.resolve(dir ?? fs.mkdtempSync(path.join(os.tmpdir(), 'stub-api-')))
  const stored = path.join(dir, 'stub-uploads')
  fs.mkdirSync(stored, { recursive: true })
  const log = path.join(dir, CALL_LOG)
  const calls = []
  const requests = new Map() // request id -> record
  const keys = new Map() // Idempotency-Key -> { fingerprint, id }
  const signatures = new Map() // upload name -> signature
  const signedTypes = new Map() // upload name -> the content type it was signed for
  let url = ''

  /** The switch file's words, or null when it is off. */
  const flag = (name) => {
    let words
    try { words = fs.readFileSync(path.join(dir, name), 'utf8').split(/\s+/).filter(Boolean) } catch { return null }
    if (words.includes('once')) fs.rmSync(path.join(dir, name), { force: true })
    return words
  }

  /** The kind of one of our own, actually uploaded, public URLs. */
  const ownUpload = (value) => {
    const prefix = `${url}/uploads/`
    if (!value.startsWith(prefix)) return null
    const name = value.slice(prefix.length)
    if (!/^[\w-]+\.\w+$/.test(name) || !fs.existsSync(path.join(stored, name))) return null
    return MIME[name.split('.').pop()].split('/')[0]
  }

  const statusOf = (r) => {
    if (r.status) return r.status
    if (flag('slow')) return 'in_progress'
    const age = Date.now() - r.acceptedAt
    if (age < delayMs) return age < delayMs / 2 ? 'queued' : 'in_progress'
    // Latched: once a request has ended, moving the switches does not change it.
    if (flag('result-nsfw')) r.status = 'nsfw'
    else if (flag('result-failed')) r.status = 'failed'
    else {
      r.status = 'completed'
      r.empty = Boolean(flag('no-output'))
    }
    r.expiresAt = new Date(Date.now() + 7 * 24 * 3600 * 1000).toISOString()
    return r.status
  }

  const handle = async (req, res) => {
    const chunks = []
    for await (const c of req) chunks.push(c)
    const raw = Buffer.concat(chunks)
    // "//" and the like are not paths URL can read; they are still calls to keep.
    let target = null
    try { target = new URL(req.url, url) } catch { /* answered below */ }
    const { pathname = req.url, search = '', searchParams } = target ?? {}

    const auth = req.headers.authorization
    const secret = /^Key [^\s:]+:(\S+)$/.exec(auth ?? '')?.[1]
    const clean = (text) => (secret && secret.length >= 4 ? text.replaceAll(secret, 'REDACTED') : text)
    const headers = Object.fromEntries(Object.entries(req.headers).map(([k, v]) => [k, clean(String(v))]))
    if (auth !== undefined) headers.authorization = auth.startsWith('Key ') ? 'Key REDACTED' : 'REDACTED'
    for (const legacy of ['hf-api-key', 'hf-secret']) if (headers[legacy] !== undefined) headers[legacy] = 'REDACTED'

    let body = null
    let parsed = true
    if (req.method === 'PUT') {
      body = { bytes: raw.length, sha256: createHash('sha256').update(raw).digest('hex') }
    } else if (raw.length) {
      try { body = JSON.parse(raw.toString('utf8')) } catch { body = clean(raw.toString('utf8')); parsed = false }
    }
    const call = {
      ts: new Date().toISOString(), method: req.method, path: clean(pathname + search), headers,
      body: parsed && body !== null ? JSON.parse(clean(JSON.stringify(body))) : body,
    }

    // Recorded before the answer leaves, so a caller that has its answer can read the call.
    const record = (status, more) => {
      Object.assign(call, { status }, more)
      calls.push(call)
      fs.appendFileSync(log, JSON.stringify(call) + '\n')
    }
    const send = (status, payload, extra = {}, more) => {
      record(status, more)
      const isBytes = Buffer.isBuffer(payload)
      const data = isBytes ? payload : payload === null ? Buffer.alloc(0) : Buffer.from(JSON.stringify(payload))
      res.writeHead(status, {
        ...(isBytes || payload === null ? {} : { 'content-type': 'application/json' }),
        'content-length': data.length, 'x-correlation-id': randomUUID(), ...extra,
      })
      res.end(req.method === 'HEAD' ? undefined : data)
    }
    const fail = (status, detail, extra, more) => send(status, { detail }, extra, more)

    if (!target) return fail(400, 'Unreadable request path')

    // ---- storage and results: no API credentials, as with a presigned URL ----
    let m
    if (req.method === 'PUT' && (m = /^\/storage\/([\w-]+\.(\w+))$/.exec(pathname))) {
      const [, name, ext] = m
      if (auth !== undefined || req.headers['hf-api-key'] || req.headers['hf-secret']) {
        return fail(400, 'API credentials must not be sent to the storage URL', {}, { violation: 'upload-carried-authorization' })
      }
      if (!signatures.has(name) || searchParams.get('signature') !== signatures.get(name)) return fail(403, 'SignatureDoesNotMatch')
      // Every returned upload header is part of the signature.
      if (req.headers['content-type'] !== signedTypes.get(name) || req.headers['x-amz-tagging'] !== 'retention=temporary') {
        return fail(403, 'SignatureDoesNotMatch: send every header in upload_headers')
      }
      if (!raw.length || !MIME[ext]) return fail(400, 'Empty upload')
      fs.writeFileSync(path.join(stored, name), raw)
      return send(200, null)
    }
    if ((req.method === 'GET' || req.method === 'HEAD') && (m = /^\/uploads\/([\w-]+\.(\w+))$/.exec(pathname))) {
      if (!ownUpload(url + pathname)) return fail(404, 'Not found')
      return send(200, fs.readFileSync(path.join(stored, m[1])), { 'content-type': MIME[m[2]] })
    }
    if ((req.method === 'GET' || req.method === 'HEAD') && (m = /^\/results\/([\w-]+)\.\w+$/.exec(pathname))) {
      if (flag('fail-result')) return fail(503, 'Storage is unavailable')
      const r = requests.get(m[1])
      if (!r || r.status !== 'completed' || r.empty) return fail(404, 'Not found')
      const isVideo = ENDPOINTS[r.endpoint].output === 'video'
      const file = isVideo ? video : image
      const ext = file ? path.extname(file).slice(1).toLowerCase() : isVideo ? 'mp4' : 'png'
      const bytes = file ? fs.readFileSync(file) : isVideo ? SMALL_MP4 : smallPng()
      return send(200, bytes, { 'content-type': MIME[ext] ?? 'application/octet-stream' })
    }

    // ---- the API itself ----
    if (!/^Key [^\s:]+:\S+$/.test(auth ?? '') || flag('fail-401')) return fail(401, 'Invalid credentials')
    const needsJson = () => (!parsed || !/^application\/json\b/.test(req.headers['content-type'] ?? '')
      ? [{ loc: ['body'], msg: 'Expected a JSON body with Content-Type: application/json', type: 'json_invalid' }]
      : null)

    if ((m = /^\/requests\/([^/]+)\/(status|cancel)$/.exec(pathname))) {
      const [, id, action] = m
      if (req.method !== (action === 'status' ? 'GET' : 'POST')) return fail(405, 'Method Not Allowed')
      if (!UUID.test(id)) return fail(422, [{ loc: ['path', 'request_id'], msg: 'Input should be a valid UUID', type: 'uuid_parsing' }])
      const r = requests.get(id)
      if (!r) return fail(404, 'Request not found')
      const status = statusOf(r)
      if (action === 'cancel') {
        if (status !== 'queued') return fail(400, 'The request has already started and can no longer be canceled')
        r.status = 'canceled'
        return send(202, null, {}, { requestId: id })
      }
      const out = { status, request_id: id, status_url: `${url}/requests/${id}/status`, cancel_url: `${url}/requests/${id}/cancel` }
      if (status === 'failed') out.error = 'Generation failed'
      if (r.expiresAt) out.expires_at = r.expiresAt
      if (status === 'completed' && !r.empty) {
        const isVideo = ENDPOINTS[r.endpoint].output === 'video'
        const file = isVideo ? video : image
        const result = { url: `${url}/results/${id}${file ? path.extname(file) : isVideo ? '.mp4' : '.png'}` }
        if (isVideo) out.video = result
        else out.images = [result]
      }
      return send(200, out, {}, { requestId: id })
    }

    if (req.method !== 'POST') return fail(404, 'Not Found')

    if (pathname === '/files/generate-upload-url') {
      const broken = needsJson()
      if (broken) return fail(422, broken)
      const type = body?.content_type
      if (!Object.hasOwn(UPLOAD_TYPES, type) || Object.keys(body).length !== 1) {
        return fail(422, [{ loc: ['body', 'content_type'], msg: 'Unsupported content type or unknown field', type: 'enum' }])
      }
      const name = `${randomUUID()}.${UPLOAD_TYPES[type]}`
      const signature = randomBytes(12).toString('hex')
      signatures.set(name, signature)
      signedTypes.set(name, type)
      return send(200, {
        public_url: `${url}/uploads/${name}`,
        upload_url: `${url}/storage/${name}?signature=${signature}`,
        content_type: type,
        upload_headers: { 'Content-Type': type, 'x-amz-tagging': 'retention=temporary' },
      })
    }

    const isEstimate = pathname.startsWith('/estimate/')
    const route = isEstimate ? pathname.slice('/estimate'.length) : pathname
    const endpoint = Object.hasOwn(ENDPOINTS, route) ? ENDPOINTS[route] : null
    if (!endpoint) return fail(404, 'Model not found')
    // Only a draft made here with draft: true can be finished, as at Higgsfield.
    const draftOf = endpoint.finishes ? requests.get(body?.draft_id) : null
    if (endpoint.finishes && draftOf?.body?.draft !== true) return fail(400, 'Completed Seedance 2.5 draft not found')
    if (isEstimate && endpoint.finishes) return send(200, { usd: ((draftOf.body.duration ?? 5) * RATES['seedance-2.5'][body?.resolution ?? '1080p']).toFixed(3) })

    if (isEstimate) {
      const errors = needsJson() ?? validate(endpoint, body, ownUpload)
      if (errors.length) return fail(422, errors)
      return send(200, { usd: endpoint.price(body).toFixed(3) })
    }

    // A submission.
    if (flag('fail-423')) return fail(423, 'Model is temporarily blocked')

    const key = req.headers['idempotency-key']
    if (key !== undefined && !/^[\x21-\x7e]{1,255}$/.test(key)) {
      return fail(422, [{ loc: ['header', 'Idempotency-Key'], msg: 'Must be 1-255 visible ASCII characters', type: 'value_error' }])
    }
    const expires = req.headers['hf-expires-after']
    if (expires !== undefined && !(Number(expires) >= 3600 && Number(expires) <= 604800)) return fail(422, 'Hf-Expires-After is out of range')
    const fingerprint = canonical([route, body, searchParams.get('hf_webhook'), expires ?? null])

    // A replay is answered before the queue or the balance is looked at: it makes nothing.
    let id = key === undefined ? undefined : keys.get(key)?.id
    const replay = id !== undefined
    if (replay) {
      if (keys.get(key).fingerprint !== fingerprint) return fail(422, 'Idempotency-Key was already used with different request parameters')
    } else {
      const errors = needsJson() ?? validate(endpoint, body, ownUpload)
      if (errors.length) return fail(422, errors)
      if (flag('fail-403')) return fail(403, 'Insufficient balance')
      const full = flag('fail-429')
      if (full) {
        const wait = Number(full.find((w) => /^\d+(\.\d+)?$/.test(w)) ?? 30)
        return fail(429, { code: 'account_queue_full', message: 'Too many queued generations for this account', retryable: true, limit: 40, retry_after_seconds: wait }, { 'retry-after': String(wait) })
      }
      if (flag('fail-503')) return fail(503, { code: 'admission_control_unavailable', message: 'Queue admission is temporarily unavailable', retryable: true })
      id = randomUUID()
      requests.set(id, { endpoint: route, body, acceptedAt: Date.now(), status: null })
      if (key !== undefined) keys.set(key, { fingerprint, id })
    }

    const more = { requestId: id, ...(replay ? { replay: true } : {}) }
    if (flag('drop-response')) {
      record(null, { ...more, dropped: true })
      return req.socket.destroy()
    }
    if (flag('fail-500-after-accept')) return fail(500, 'Internal server error', {}, more)
    return send(200, {
      status: 'queued', request_id: id,
      status_url: `${url}/requests/${id}/status`, cancel_url: `${url}/requests/${id}/cancel`,
      expires_after: Number(expires ?? 604800),
    }, {}, more)
  }

  const server = http.createServer((req, res) => {
    handle(req, res).catch((e) => {
      console.error(`stub-api: ${e.stack ?? e}`)
      if (!res.headersSent) res.writeHead(500, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ detail: 'stub error' }))
    })
  })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, '127.0.0.1', resolve)
  })
  url = `http://127.0.0.1:${server.address().port}`

  const close = () => new Promise((resolve) => {
    server.close(() => resolve())
    server.closeAllConnections() // keep-alive sockets would hold a test open
  })
  return { url, calls, log, dir, close }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const stub = await startStubApi({
    port: Number(process.argv[2] ?? 3198),
    dir: process.env.STUB_DIR,
    // A small delay so "generating now" is observable.
    delayMs: Number(process.env.STUB_DELAY_MS ?? 1500),
  })
  console.log(`fake Higgsfield API on ${stub.url}\nswitches and call log in ${stub.dir}`)
}
