/**
 * The Higgsfield API as a provider (https://docs.higgsfield.ai): an API key,
 * billed in US dollars. The interface is the one cli.mjs exports.
 *
 * Money safety rests on one rule: a job id is bought at most once. Before the
 * POST the exact endpoint, body and Idempotency-Key are written to
 * queue/api/<jobId>.json. A lost answer, a crash or a restart replays precisely
 * that, which Higgsfield answers with the original request instead of a new one.
 * The record goes only when we know nothing was made, or when the worker has
 * written the ledger row (settle).
 *
 * The key is sent to one base address only: never to an address a response
 * names (status_url, upload_url), and it is scrubbed from everything returned,
 * stored or thrown.
 */
import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import { apiAuthorization } from '../provider-setting.mjs'
import { roundUsd } from '../money.mjs'
import { UploadError, uploadReference } from './uploads.mjs'

const REAL_BASE = 'https://api.higgsfield.ai'
const LOOPBACK = ['localhost', '127.0.0.1', '[::1]']
const NO_REQUEST = '00000000-0000-4000-8000-000000000000'
const NO_KEY = 'no Higgsfield API key is set: add HF_API_KEY and HF_API_SECRET to 10_PANEL/.env.local'
const BAD_KEY = 'the Higgsfield API key was not accepted'
const NO_FUNDS = 'the Higgsfield API refused for lack of funds: add funds in the Higgsfield console'
const KEY_CODES = {
  api_key_disabled: 'this Higgsfield API key is disabled: enable it or create a new one in the Higgsfield console',
  api_key_expired: 'this Higgsfield API key has expired: create a new one in the Higgsfield console',
}
/** A 403 is lack of funds or a dead key; only the server's `code` tells them apart. */
const FORBIDDEN = 'the Higgsfield API refused: not enough funds, or the key is disabled or expired; check both in the Higgsfield console'
const SENDING = 'another attempt at this job is sending it to Higgsfield right now; it is picked up again'
/** Records being submitted by this process, so an overlapping create() does not send beside it. */
const sending = new Set()
const TERMINAL = ['completed', 'failed', 'nsfw', 'canceled']
const REQUEST_ID_RX = /^[A-Za-z0-9_-]{1,128}$/
const JOB_ID_RX = /^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,127}$/
const TOKEN_RX = /<<<image_(\d+)>>>/g
/** Refusals that prove the request was not taken on. */
const DEFINITE = [400, 401, 402, 403, 404, 413, 415, 422, 423, 429, 503]
/** The catalogue's reference params and the kind of file each takes. */
const REFERENCE_KINDS = {
  image_references: 'image', start_image: 'image', end_image: 'image',
  audio_references: 'audio', video_references: 'video',
}

const isHttpUrl = (v) => /^https?:\/\//i.test(String(v))

/** "60m", "90s", "1h" -> milliseconds; null when unreadable. */
function durationMs(text) {
  const m = String(text ?? '').trim().match(/^(\d+(?:\.\d+)?)\s*(ms|s|m|h)?$/i)
  if (!m) return null
  return Number(m[1]) * { ms: 1, s: 1000, m: 60_000, h: 3_600_000 }[(m[2] ?? 's').toLowerCase()]
}

/**
 * Where the API is, for this process: { base, sandbox } or { why }. An override
 * must be this computer, so no setting can send the key somewhere else; and a
 * sandbox (fake CLI) never reaches the real API.
 */
function apiBase(env = process.env) {
  const override = String(env.SHM_HIGGSFIELD_API_BASE ?? '').trim()
  if (!override) {
    return env.SHM_HIGGSFIELD_JS
      ? { why: 'this is a sandbox (SHM_HIGGSFIELD_JS is set): set SHM_HIGGSFIELD_API_BASE to the fake API to generate here' }
      : { base: REAL_BASE, sandbox: false }
  }
  let url = null
  try { url = new URL(override) } catch { /* refused below */ }
  if (!url || !['http:', 'https:'].includes(url.protocol) || !LOOPBACK.includes(url.hostname) || url.username || url.password) {
    return { why: 'SHM_HIGGSFIELD_API_BASE is refused: it may only be an address on this computer (localhost, 127.0.0.1 or [::1])' }
  }
  return { base: override.replace(/\/+$/, ''), sandbox: true }
}

/** { base, sandbox, auth } when a call can be made, else { why }. */
/** Every key value this process has sent with, so an old one is still hidden after a change. */
const usedKeys = new Set()

function connection() {
  const where = apiBase()
  if (where.why) return where
  const auth = apiAuthorization()
  if (!auth) return { why: NO_KEY }
  // fetch would quote a malformed header value in its error.
  if (/[^\x20-\x7e]/.test(auth)) return { why: 'HF_API_KEY or HF_API_SECRET in 10_PANEL/.env.local has characters a key cannot have; paste them again' }
  for (const s of [process.env.HF_API_SECRET, process.env.HF_API_KEY]) usedKeys.add(String(s ?? '').trim())
  // The mark belongs to the key this connection sends with: .env.local can change while references upload.
  return { ...where, auth, mark: keyMark() }
}

/** Which key a request was sent with: a one-way mark of the key's id, never of its secret. */
const keyMark = () => createHash('sha256').update(String(process.env.HF_API_KEY ?? '').trim()).digest('hex').slice(0, 12)

/** A copy of anything with the key taken out of every string. */
function scrub(value, env = process.env) {
  const secrets = [env.HF_API_SECRET, env.HF_API_KEY, ...usedKeys]
    .flatMap((s) => [String(s ?? ''), String(s ?? '').trim()])
    .filter((s) => s.length >= 4)
    .sort((a, b) => b.length - a.length)
  const text = (s) => {
    let out = s.replace(/Key\s+[A-Za-z0-9_-]{8,}:[A-Za-z0-9_-]{8,}/g, 'Key [hidden]')
    for (const secret of secrets) out = out.split(secret).join('[hidden]')
    return out
  }
  const walk = (v) => {
    if (typeof v === 'string') return text(v)
    if (Array.isArray(v)) return v.map(walk)
    if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [text(k), walk(x)]))
    return v
  }
  return walk(value)
}

/** What the server said, short enough for a reason line. */
function detailOf(json) {
  const d = json?.detail ?? json?.error ?? json?.message
  if (!d) return ''
  const t = typeof d === 'string' ? d : [d].flat().map((x) => (typeof x === 'string' ? x : x?.msg ?? x?.message ?? JSON.stringify(x))).join('; ')
  // Scrubbed before it is cut: half a key left by the cut would no longer be recognised.
  return scrub(t).slice(0, 300)
}

/** Why a 403 was refused. */
function forbidden(json) {
  const code = String(json?.code ?? json?.detail?.code ?? '')
  if (Object.hasOwn(KEY_CODES, code)) return KEY_CODES[code]
  const detail = detailOf(json)
  return detail ? `${FORBIDDEN}: ${detail}` : FORBIDDEN
}

function retryAfterMs(res) {
  const h = res.headers.get('retry-after')
  if (!h) return undefined
  const s = Number(h)
  const ms = Number.isFinite(s) ? s * 1000 : Date.parse(h) - Date.now()
  return Number.isFinite(ms) && ms > 0 ? ms : undefined
}

const withCorrelation = (reason, res) => {
  const id = res?.status >= 500 ? res.headers.get('x-correlation-id') : null
  return id ? `${reason} (correlation id ${id})` : reason
}

/** The deliverables of a finished request. Only these fields: anything else may echo our own inputs. */
function outputUrls(json, inputs = new Set()) {
  const found = [
    ...(Array.isArray(json?.images) ? json.images.map((i) => i?.url) : []),
    json?.video?.url,
    json?.audio?.url,
    ...(Array.isArray(json?.audios) ? json.audios.map((a) => a?.url) : []),
  ]
  return [...new Set(found.filter((u) => typeof u === 'string' && isHttpUrl(u) && !inputs.has(u)))]
}

const result = (outcome, fields = {}) => {
  const r = { outcome, id: null, urls: [], status: null, reason: null, raw: null, ...fields }
  return { ...r, reason: scrub(r.reason), raw: scrub(r.raw) }
}

/**
 * The exact request for a job: { path, body }. `toUrl(value, kind)` turns a local
 * reference into a URL (an upload to generate, a placeholder to price). Throws
 * UploadError before any upload when the model cannot take what was asked.
 */
async function buildRequest(model, params, entry, toUrl) {
  const spec = entry?.api
  if (!spec?.endpoints) throw new UploadError('failed', `${model} is not available through the Higgsfield API; switch to CLI for this model`)
  const present = Object.entries(params ?? {})
    .filter(([, v]) => v !== undefined && v !== null && v !== '' && !(Array.isArray(v) && v.length === 0))
  // Finishing a draft: its prompt, references, length and sound are Higgsfield's already, so only its id
  // and the resolution are sent and nothing is uploaded. Never a fresh generation in its place.
  if (params?.draft_job_id) {
    if (!spec.finalize?.path) throw new UploadError('failed', `${model} drafts cannot be finished through the Higgsfield API`)
    return {
      path: String(spec.finalize.path).replace(/^\/+/, ''),
      body: { [spec.finalize.idField]: String(params.draft_job_id), ...(params.resolution && { resolution: params.resolution }) },
    }
  }
  const hasRefs = present.some(([k]) => REFERENCE_KINDS[k])
  const endpoint = hasRefs ? spec.endpoints.refs : spec.endpoints.text
  if (!endpoint?.path) {
    throw new UploadError('failed', hasRefs
      ? `${model} takes no reference files through the Higgsfield API`
      : `${model} needs a reference image through the Higgsfield API`)
  }
  const listed = new Set(endpoint.params ?? [])
  const takes = (k) => listed.has(k) || listed.has(spec.fields?.[k] ?? k)
  // A paid generation without the reference it was written around is worse than none.
  const dropped = present.find(([k]) => REFERENCE_KINDS[k] && !takes(k))
  if (dropped) throw new UploadError('failed', `${model} takes no ${dropped[0].replace(/_/g, ' ')} through the Higgsfield API`)

  const body = {}
  for (const [k, v] of present) {
    if (k !== 'prompt' && !takes(k)) continue
    const field = spec.fields?.[k] ?? k
    if (REFERENCE_KINDS[k]) {
      const urls = []
      for (const item of [v].flat()) urls.push(isHttpUrl(item) ? String(item) : await toUrl(String(item), REFERENCE_KINDS[k], urls.length))
      if (field.endsWith('_urls')) body[field] = [...(body[field] ?? []), ...urls]
      else if (urls.length === 1) body[field] = urls[0]
      else throw new UploadError('failed', `${model} takes one file as ${field} through the Higgsfield API; ${urls.length} attached`)
    } else if (k === 'prompt' && spec.imageToken) {
      body[field] = String(v).replace(TOKEN_RX, (_, n) => spec.imageToken.replaceAll('{n}', n))
    } else {
      body[field] = v
    }
  }
  return { path: String(endpoint.path).replace(/^\/+/, ''), body }
}

/**
 * Some models (Seedance) answer the estimate with a price list in words, not a
 * dollar figure: "Without video input: 480p: $0.1177; 720p: $0.2647 ... With
 * video input: ...". Total = rate x seconds. NaN, never a guess, when the list
 * has no rate for the resolution asked or the length is unknown, so the row
 * stays unpriced and nothing is bought on a made-up price.
 */
export function priceFromDescription(text, params, entry) {
  const t = String(text ?? '')
  if (!t) return NaN
  // What the model does when the job names none is its catalogue default, not its cheapest stage.
  const dflt = (name) => entry?.params?.find?.((p) => p.name === name)?.default
  const resolution = String(params?.resolution ?? dflt('resolution') ?? '').trim()
  const seconds = Number(params?.duration ?? dflt('duration'))
  if (!/^(\d{3,4}p|4k)$/i.test(resolution) || !Number.isFinite(seconds) || seconds <= 0) return NaN
  const hasVideo = [params?.video_references].flat().some((v) => v !== undefined && v !== null && v !== '')
  // "With video input" is not inside "Without video input", so this splits the two lists.
  const at = t.indexOf('With video input')
  const section = at < 0 ? t : hasVideo ? t.slice(at) : t.slice(0, at)
  const m = new RegExp(`(?:^|[^0-9a-z])${resolution}\\s*:\\s*\\$\\s*([0-9]+(?:\\.[0-9]+)?)`, 'i').exec(section)
    // Finishing a draft may be worded the other way round: "$0.197 (1080p)".
    ?? new RegExp(`\\$\\s*([0-9]+(?:\\.[0-9]+)?)\\s*\\(${resolution}\\)`, 'i').exec(section)
  if (!m) return NaN
  return Math.round(Number(m[1]) * seconds * 1e6) / 1e6
}

/**
 * @param {object} [options]  timings and fetch, injected by tests
 */
export function createApiProvider({
  retryDelaysMs = [1000, 3000, 8000],
  pollMs = 2000,
  pollMaxMs = 10_000,
  requestTimeoutMs = 60_000,
  uploadTimeoutMs = 10 * 60_000,
  waitMs = null,
  fetch: fetchImpl = (...a) => globalThis.fetch(...a),
} = {}) {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
  // Loaded on first use: project.mjs needs a project, and ready() and estimate() do not.
  const project = () => import('../project.mjs')

  /** One call with the key. Answers { res, json }; throws on a network failure or timeout. */
  async function send(conn, method, route, { body, headers = {}, timeoutMs = requestTimeoutMs } = {}) {
    try {
      const res = await fetchImpl(`${conn.base}/${route}`, {
        method,
        redirect: 'manual', // a redirect could take the key to another host
        headers: { Authorization: conn.auth, ...(body !== undefined && { 'Content-Type': 'application/json' }), ...headers },
        ...(body !== undefined && { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(Math.max(1, Math.ceil(timeoutMs))),
      })
      let json = null
      try { json = JSON.parse(await res.text()) } catch { /* not JSON, or cut off */ }
      return { res, json }
    } catch (e) {
      throw new Error(scrub(e?.name === 'TimeoutError' ? 'the Higgsfield API did not answer in time' : `could not reach the Higgsfield API (${e?.cause?.code ?? e?.message ?? e})`))
    }
  }

  /** A call that costs nothing (price, upload URL), repeated through passing trouble. */
  async function sendFree(conn, route, body) {
    for (let attempt = 0; ; attempt++) {
      const last = attempt >= retryDelaysMs.length
      try {
        const out = await send(conn, 'POST', route, { body })
        if (last || !(out.res.status >= 500 && out.res.status !== 503)) return out
      } catch (e) {
        if (last) throw e
      }
      await sleep(retryDelaysMs[attempt])
    }
  }

  /** What a refusal that made nothing means. */
  function refusal(res, json) {
    const detail = detailOf(json)
    const said = detail ? `: ${detail}` : ''
    switch (res.status) {
      case 401: return { outcome: 'blocked', reason: BAD_KEY }
      case 402: return { outcome: 'blocked', reason: `${NO_FUNDS}${said}` }
      case 403: return { outcome: 'blocked', reason: forbidden(json) }
      case 423:
      case 429:
      case 503: return {
        outcome: 'at_limit',
        retryAfterMs: retryAfterMs(res),
        reason: withCorrelation(res.status === 429
          ? `the Higgsfield API is at its limit for this account; it goes again shortly${said}`
          : `this model is not taking requests just now; it goes again shortly${said}`, res),
      }
      default: return { outcome: 'failed', reason: `the Higgsfield API refused the request (HTTP ${res.status})${said}` }
    }
  }

  // ------------------------------------------------------------ the durable record

  async function recordFile(jobId) {
    if (!JOB_ID_RX.test(String(jobId ?? ''))) throw new Error(`not a job id: ${jobId}`)
    const { P } = await project()
    return path.join(P.queueDir, 'api', `${jobId}.json`)
  }

  /**
   * The record, null when there is none. A file that is there but unreadable is
   * { state: 'damaged' }: it means a request may have been sent, so it must
   * never be taken for "nothing yet".
   */
  async function pending(jobId) {
    const file = await recordFile(jobId)
    try {
      const r = JSON.parse(await fs.readFile(file, 'utf8'))
      const sound = typeof r?.key === 'string' && typeof r.endpoint === 'string' && r.body && typeof r.body === 'object'
        && (r.state === 'submitting' || (r.state === 'accepted' && REQUEST_ID_RX.test(r.requestId ?? '')))
      return sound ? r : { jobId, state: 'damaged' }
    } catch (e) {
      return e.code === 'ENOENT' ? null : { jobId, state: 'damaged' }
    }
  }

  /** `exclusive`: create only if there is no record yet; false when there is one. */
  async function writeRecord(record, { exclusive = false } = {}) {
    const { replaceFile } = await project()
    const file = await recordFile(record.jobId)
    await fs.mkdir(path.dirname(file), { recursive: true })
    const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`
    // The body is stored as sent, untouched: a replay must match it exactly. The key is never in it.
    const text = JSON.stringify({ ...record, statusUrl: scrub(record.statusUrl) }, null, 2) + '\n'
    const handle = await fs.open(tmp, 'w')
    try {
      await handle.writeFile(text, 'utf8')
      await handle.sync() // on disk before anything is bought
    } finally {
      await handle.close()
    }
    if (!exclusive) {
      await replaceFile(tmp, file)
      return true
    }
    try {
      try {
        await fs.link(tmp, file) // whole or not at all, and never over another
      } catch (e) {
        if (e.code === 'EEXIST') throw e
        // A disk without hard links.
        await fs.writeFile(file, text, { flag: 'wx', flush: true })
      }
      return true
    } catch (e) {
      if (e.code === 'EEXIST') return false
      throw e
    } finally {
      await fs.rm(tmp, { force: true }).catch(() => {})
    }
  }

  async function settle(jobId) {
    await fs.rm(await recordFile(jobId), { force: true })
  }

  // ------------------------------------------------------------ account

  let readyKey = ''
  let readyAt = 0
  async function ready() {
    const conn = connection()
    if (conn.why) return { ok: false, reason: conn.why }
    const key = `${conn.base} ${conn.auth}`
    if (key === readyKey && Date.now() - readyAt < 60_000) return { ok: true, reason: null }
    try {
      const { res, json } = await send(conn, 'GET', `requests/${NO_REQUEST}/status`, { timeoutMs: Math.min(30_000, requestTimeoutMs) })
      // "No such request" is the answer to a good key.
      if (res.status === 404 || res.ok) {
        readyKey = key
        readyAt = Date.now()
        return { ok: true, reason: null }
      }
      if (res.status === 401) return { ok: false, reason: BAD_KEY }
      if (res.status === 403) return { ok: false, reason: scrub(forbidden(json)) }
      return { ok: false, reason: scrub(withCorrelation(`the Higgsfield API answered HTTP ${res.status}${detailOf(json) ? `: ${detailOf(json)}` : ''}`, res)) }
    } catch (e) {
      return { ok: false, reason: scrub(e.message) }
    }
  }

  async function account() {
    const r = await ready()
    // The API documents no balance endpoint: spend is counted from the ledger.
    return r.ok
      ? { ok: true, provider: 'api', label: 'API key', plan: null, credits: null }
      : { ok: false, provider: 'api', reason: r.reason }
  }

  async function estimate(model, params, { entry } = {}) {
    const fail = (error, raw = null) => ({ amount: null, raw: scrub(raw), error: scrub(error) })
    const conn = connection()
    if (conn.why) return fail(conn.why)
    try {
      // No upload just to price: one placeholder address per reference.
      const ext = { image: 'jpg', audio: 'wav', video: 'mp4' }
      let n = 0
      const req = await buildRequest(model, params, entry, async (_file, kind) => `https://example.com/reference-${++n}.${ext[kind]}`)
      const { res, json } = await sendFree(conn, `estimate/${req.path}`, req.body)
      if (!res.ok) return fail(withCorrelation(refusal(res, json).reason, res), json)
      let usd = json?.usd === undefined || json.usd === null || json.usd === '' ? NaN : Number(json.usd)
      // Seedance answers with a price list in words instead of `usd`.
      if (!Number.isFinite(usd)) usd = priceFromDescription(json?.pricing_description, params, entry)
      // A finish whose answer cannot be read: Higgsfield documents it at the same rate per second as a
      // generation of that resolution, so that is asked instead. Only after it accepted the draft itself.
      if (!Number.isFinite(usd) && params?.draft_job_id) {
        const { draft_job_id: _id, draft: _draft, ...plain } = params
        return await estimate(model, plain, { entry })
      }
      if (!Number.isFinite(usd) || usd < 0) return fail('the price came back without a dollar figure', json)
      return { amount: { unit: 'usd', value: roundUsd(usd) }, raw: scrub(json), error: null }
    } catch (e) {
      return fail(e.message)
    }
  }

  // ------------------------------------------------------------ generate

  async function upload(conn, file, kind) {
    const { P } = await project()
    return uploadReference(file, {
      kind,
      cacheFile: path.join(P.queueDir, 'api', 'uploads.json'),
      base: conn.base,
      retryDelaysMs,
      sleep,
      createUrl: async (type) => {
        let out
        try { out = await sendFree(conn, 'files/generate-upload-url', { content_type: type }) } catch (e) {
          throw new UploadError('at_limit', `uploading ${path.basename(file)} did not work: ${e.message}`)
        }
        const { res, json } = out
        if (!res.ok) {
          const r = res.status >= 500 ? { outcome: 'at_limit', reason: withCorrelation(`the Higgsfield API could not take an upload (HTTP ${res.status}); it is tried again shortly`, res) } : refusal(res, json)
          throw new UploadError(r.outcome, r.reason, r)
        }
        // A sandbox stays on this computer; the real service hands out https.
        const safe = (u) => {
          try {
            const url = new URL(u)
            return conn.sandbox ? LOOPBACK.includes(url.hostname) : url.protocol === 'https:'
          } catch { return false }
        }
        if (!safe(json?.upload_url) || !safe(json?.public_url)) throw new UploadError('failed', 'the Higgsfield API gave an upload address that cannot be used')
        return json
      },
      put: (url, init) => fetchImpl(url, { ...init, redirect: 'manual', signal: AbortSignal.timeout(uploadTimeoutMs) }),
    })
  }

  /**
   * POST the recorded request until it is known to be accepted or refused.
   * `replay`: the record was there before this call, so an earlier POST may have
   * been accepted and a refusal now proves nothing about it: the record stays.
   * Answers { requestId } or { done: Result }.
   */
  async function submit(conn, record, replay) {
    let ambiguous = replay
    let why = 'no answer'
    for (let attempt = 0; attempt <= retryDelaysMs.length; attempt++) {
      if (attempt) await sleep(retryDelaysMs[attempt - 1])
      // Another process that had just created this record may have been refused and deleted it
      // since it was read: never send with nothing on disk.
      if (replay) await writeRecord(record, { exclusive: true })
      let out
      try {
        out = await send(conn, 'POST', record.endpoint, { body: record.body, headers: { 'Idempotency-Key': record.key } })
      } catch (e) {
        ambiguous = true
        why = e.message
        continue
      }
      const { res, json } = out
      if (res.ok && REQUEST_ID_RX.test(json?.request_id ?? '')) {
        return { requestId: json.request_id, statusUrl: json.status_url ?? null }
      }
      if (res.status === 422 && /idempotency-key was already used/i.test(detailOf(json))) {
        return {
          done: result('failed', {
            raw: json,
            keepRecord: true,
            reason: `DO NOT RETRY BLINDLY: Higgsfield says this job's Idempotency-Key was already used with a different request, so it may already have been bought. Check the Higgsfield console; the record is kept in queue/api/${record.jobId}.json`,
          }),
        }
      }
      if (DEFINITE.includes(res.status)) {
        const r = refusal(res, json)
        // 'accepted' on disk means another process got this same key taken on meanwhile.
        if (!ambiguous) { if ((await pending(record.jobId))?.state !== 'accepted') await settle(record.jobId) }
        else if (r.outcome === 'failed') {
          r.reason += ' (an earlier attempt may have been accepted: check the Higgsfield console)'
          r.keepRecord = true
        }
        return { done: result(r.outcome, { ...r, raw: json }) }
      }
      ambiguous = true
      why = withCorrelation(res.ok ? 'the answer had no request id' : `HTTP ${res.status}`, res)
    }
    return {
      done: result('unsure', {
        reason: `the Higgsfield API may or may not have accepted this job (${why}); it is sent again with the same key, so it cannot be bought twice`,
      }),
    }
  }

  /** Watch a request to its end. */
  async function poll(conn, id, { cfg, killMs, inputs } = {}) {
    const limit = waitMs ?? durationMs(cfg?.api?.waitTimeout) ?? killMs ?? 60 * 60_000
    const deadline = Date.now() + limit
    let delay = pollMs
    let unknown = 0
    let status = null
    let trouble = ''
    for (;;) {
      let pause = delay
      try {
        const left = deadline - Date.now()
        const { res, json } = await send(conn, 'GET', `requests/${encodeURIComponent(id)}/status`, {
          timeoutMs: Math.min(requestTimeoutMs, Math.max(left, pollMaxMs)),
        })
        if (res.status === 401) return result('blocked', { id, status, reason: BAD_KEY })
        if (res.status === 403) return result('blocked', { id, status, reason: forbidden(json) })
        if (res.status === 404) {
          // Just accepted, it may not be visible yet; still unknown after that, it is not coming.
          if (++unknown >= 5) {
            return result('timed_out', { id, raw: json, reason: `Higgsfield does not know request ${id} for this API key (another account's key, or older than it keeps); check the Higgsfield console. Put that account's key back, or if there is no such job there, delete its file in queue/api to send it again` })
          }
        } else if (res.ok && typeof json?.status === 'string') {
          unknown = 0
          trouble = ''
          status = json.status.toLowerCase()
          if (TERMINAL.includes(status)) {
            if (status === 'completed') {
              const urls = outputUrls(json, inputs)
              return urls.length
                ? result('completed', { id, urls, status, raw: json })
                : result('no_result', { id, status, raw: json, reason: 'Higgsfield returned no file (status: completed)' })
            }
            const detail = detailOf(json)
            const what = status === 'nsfw' ? 'Higgsfield moderation rejected it (nsfw); it is not charged'
              : status === 'canceled' ? 'the request was canceled'
                : 'Higgsfield could not generate it; a failed request is not charged'
            return result('failed', { id, status, raw: json, reason: detail ? `${what}: ${detail}` : what })
          }
        } else {
          trouble = withCorrelation(`HTTP ${res.status}`, res)
          if (res.status === 429) pause = Math.max(pause, retryAfterMs(res) ?? 0)
        }
      } catch (e) {
        trouble = e.message
      }
      const left = deadline - Date.now()
      if (left <= 0) {
        return result('timed_out', {
          id,
          status,
          reason: `Higgsfield did not finish within ${cfg?.api?.waitTimeout ?? `${Math.round(limit / 1000)}s`}; it may still complete and be charged${trouble ? ` (last answer: ${trouble})` : ''}`,
        })
      }
      await sleep(Math.min(pause * (1 + Math.random() * 0.2), left))
      delay = Math.min(delay * 1.5, pollMaxMs)
    }
  }

  async function create({ jobId, model, params, entry, cfg, killMs, onSubmitted } = {}) {
    let record = null
    let mayBeBought = false
    let claim = null
    try {
      const conn = connection()
      if (conn.why) return result('blocked', { reason: conn.why })
      record = await pending(jobId)
      if (record?.state !== 'accepted') {
        const file = await recordFile(jobId)
        if (sending.has(file)) return result('unsure', { reason: SENDING })
        sending.add(file)
        claim = file
        // Read again now that nobody here can change it: an overlapping call may have been
        // refused and deleted it, and what was read before must never be sent with nothing on disk.
        const seen = record
        record = await pending(jobId)
        if (seen && !record) return result('unsure', { reason: SENDING })
      }
      if (record?.state === 'damaged') {
        return result('unsure', { reason: `the submission record queue/api/${jobId}.json is damaged, so it is not known whether this job was bought: check the Higgsfield console, then delete the file to run it` })
      }
      // An Idempotency-Key only protects within one account, and a different API key may be another account.
      if (record?.state === 'submitting' && record.sentWith && record.sentWith !== conn.mark) {
        return result('blocked', { reason: `this job was sent with a different API key, and it is not known whether it was accepted: put that key back, or if that account's Higgsfield console does not show it, delete queue/api/${jobId}.json to send it with this one` })
      }
      const replay = Boolean(record)
      mayBeBought = replay

      if (!record) {
        const req = await buildRequest(model, params, entry, (file, kind) => upload(conn, file, kind))
        record = {
          jobId, key: randomUUID(), endpoint: req.path, body: req.body,
          state: 'submitting', requestId: null, statusUrl: null, sentWith: conn.mark, createdAt: new Date().toISOString(),
        }
        let first
        try {
          first = await writeRecord(record, { exclusive: true })
        } catch (e) {
          return result('blocked', { reason: `could not save the submission record, so nothing was sent (${e.code ?? e.message})` })
        }
        if (!first) {
          // Someone else's record got there first: theirs is the one purchase. Join it once accepted.
          mayBeBought = true
          record = await pending(jobId)
          if (record?.state !== 'accepted') return result('unsure', { reason: SENDING })
        }
      }

      if (record.state !== 'accepted') {
        mayBeBought = true
        const sent = await submit(conn, record, replay)
        if (sent.done) {
          // A replay never gives up its record, even one removed while it was sending.
          if (replay) await writeRecord(record, { exclusive: true }).catch(() => {})
          return sent.done
        }
        record = { ...record, state: 'accepted', requestId: sent.requestId, statusUrl: sent.statusUrl }
        // Not saved: the record still says submitting, and a replay returns this same request.
        await writeRecord(record).catch(() => {})
      }
      sending.delete(claim)
      claim = null

      try { await onSubmitted?.(record.requestId) } catch { /* the request is bought either way: keep watching it */ }
      const inputs = new Set(Object.values(record.body).flat().filter((v) => typeof v === 'string' && isHttpUrl(v)))
      return await poll(conn, record.requestId, { cfg, killMs, inputs })
    } catch (e) {
      if (e instanceof UploadError) return result(e.outcome, { reason: e.message, retryAfterMs: e.retryAfterMs })
      const reason = scrub(String(e?.message ?? e))
      return mayBeBought
        ? result('unsure', { id: record?.requestId ?? null, reason: `something went wrong while this job was at Higgsfield (${reason}); it is picked up again` })
        : result('failed', { reason })
    } finally {
      if (claim) sending.delete(claim)
    }
  }

  async function fetchById(id, { cfg, killMs } = {}) {
    const conn = connection()
    if (conn.why) return result('blocked', { id, reason: conn.why })
    if (!REQUEST_ID_RX.test(String(id ?? ''))) return result('failed', { reason: `not a Higgsfield request id: ${id}` })
    return poll(conn, id, { cfg, killMs })
  }

  /** Nothing to search for: a lost answer is resolved by replaying the same Idempotency-Key. */
  async function findLanded() { return null }

  return { name: 'api', unit: 'usd', ready, estimate, create, fetchById, findLanded, pending, settle, account }
}

export const api = createApiProvider()
