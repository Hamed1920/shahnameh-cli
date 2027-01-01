/**
 * BytePlus AI MediaKit, the upscaler of API mode: one tool, enhance-video, which takes a finished
 * video and returns it larger (https://docs.byteplus.com/en/docs/byteplus-vod/ai-mediakit-create-a-video-enhancement-task).
 * No prompt is ever sent, so nothing can be generated here. The interface is the one cli.mjs exports;
 * only upscales reach it (providerForJob in index.mjs).
 *
 * The same money rule as api.mjs: a job id is bought at most once. The exact request is on disk before
 * the POST, and its client_token makes BytePlus answer a repeat with the first task instead of a new
 * one. BytePlus remembers a token for 24 hours, so an older unanswered submission is never repeated.
 *
 * The video goes up as a private upload that BytePlus deletes after a day; it never gets a public
 * address. The key is sent to one base address only, and taken out of everything returned or stored.
 */
import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import { roundUsd } from '../money.mjs'
import { mp4Info } from '../mp4.mjs'
import { upscaleKey } from '../provider-setting.mjs'
import { LOOPBACK, durationMs, retryAfterMs } from './api.mjs'
import { submissionRecords } from './records.mjs'

const REAL_BASE = 'https://mediakit.ap-southeast-1.bytepluses.com'
const ENDPOINT = 'api/v1/tools/enhance-video'
const TASK_ID_RX = /^[A-Za-z0-9_-]{1,128}$/
export const NO_UPSCALE_KEY = 'no BytePlus key is set: add BYTEPLUS_MEDIAKIT_API_KEY to 10_PANEL/.env.local to upscale in API mode'
const BAD_KEY = 'BytePlus did not accept the key: BYTEPLUS_MEDIAKIT_API_KEY must be an AI MediaKit key, a ModelArk key does not work'
const SENDING = 'another attempt at this upscale is sending it to BytePlus right now; it is picked up again'
/** An hour short of the day BytePlus remembers a client_token, and keeps the upload. */
const TOKEN_MS = 23 * 3600_000
const CONTENT_TYPES = { '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.mov': 'video/quicktime' }

// ---------------------------------------------------------------- price
// BytePlus has no price endpoint. This is its published list
// (https://docs.byteplus.com/en/docs/byteplus-vod/ai-mediakit-pricing, read 2027-01-01):
// minutes of output x coefficient x base price.

const USD_PER_MINUTE = 0.2066
/** Output no larger than this (long side x short side) -> coefficient, standard version, up to 30 fps. */
const TIERS = [[1280, 720, 1], [1920, 1080, 2], [2560, 1440, 4], [3840, 2160, 8]]

/** The size a request comes back at: `resolution` is its short side, as is resolution_limit. */
function outputSize(info, params) {
  const short = params.resolution_limit ?? { '720p': 720, '1080p': 1080, '2k': 1440, '4k': 2160 }[params.resolution]
  if (!short) return null
  const ratio = Math.max(info.width, info.height) / Math.min(info.width, info.height)
  return { short, long: Math.round(short * ratio) }
}

/** Dollars for this upscale, or NaN when anything it depends on is not known. Never a guess. */
export function upscalePrice(info, params) {
  if (!info?.width || !info.height || !(info.duration > 0) || !(info.fps > 0)) return NaN
  const out = outputSize(info, params)
  const tier = out && TIERS.find(([long, short]) => out.long <= long && out.short <= short)
  const rate = Math.round(info.fps) <= 30 ? 1 : Math.round(info.fps) <= 60 ? 2 : Math.round(info.fps) <= 120 ? 4 : NaN
  const version = { standard: 1, professional: 10 }[params.tool_version]
  if (!tier || !version) return NaN
  return roundUsd((info.duration / 60) * USD_PER_MINUTE * tier[2] * rate * version)
}

/**
 * 4k for this shape: the preset for 16:9 and narrower; for wider footage a short side that keeps the
 * long one within 3840, where the preset would overshoot into the next, twice as dear, price.
 */
export function fourK(info) {
  const long = Math.max(info.width, info.height)
  const short = Math.min(info.width, info.height)
  return long * 9 <= short * 16 ? { resolution: '4k' } : { resolution_limit: Math.floor((3840 * short) / long / 2) * 2 }
}

// ---------------------------------------------------------------- connection

function connection(env = process.env) {
  const override = String(env.SHM_BYTEPLUS_API_BASE ?? '').trim()
  let base = REAL_BASE
  if (override) {
    let url = null
    try { url = new URL(override) } catch { /* refused below */ }
    if (!url || !['http:', 'https:'].includes(url.protocol) || !LOOPBACK.includes(url.hostname) || url.username || url.password) {
      return { why: 'SHM_BYTEPLUS_API_BASE is refused: it may only be an address on this computer (localhost, 127.0.0.1 or [::1])' }
    }
    base = override.replace(/\/+$/, '')
  } else if (env.SHM_HIGGSFIELD_JS) {
    return { why: 'this is a sandbox (SHM_HIGGSFIELD_JS is set): set SHM_BYTEPLUS_API_BASE to a fake BytePlus to upscale here' }
  }
  const key = upscaleKey(env)
  if (!key) return { why: NO_UPSCALE_KEY }
  // fetch would quote a malformed header value in its error.
  if (/[^\x21-\x7e]/.test(key)) return { why: 'BYTEPLUS_MEDIAKIT_API_KEY in 10_PANEL/.env.local has characters a key cannot have; paste it again' }
  usedKeys.add(key)
  return { base, key, sandbox: Boolean(override), mark: createHash('sha256').update(key).digest('hex').slice(0, 12) }
}

/** Every key this process has sent with, so an old one is still hidden after a change. */
const usedKeys = new Set()

/** A copy of anything with the key taken out of every string. */
function scrub(v) {
  if (typeof v === 'string') return [...usedKeys].filter((k) => k.length >= 4).sort((a, b) => b.length - a.length).reduce((s, k) => s.split(k).join('[hidden]'), v)
  if (Array.isArray(v)) return v.map(scrub)
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [scrub(k), scrub(x)]))
  return v
}

const result = (outcome, fields = {}) => scrub({ outcome, id: null, urls: [], status: null, reason: null, raw: null, ...fields })
/** Scrubbed before it is cut: half a key left by the cut would no longer be recognised. */
const said = (json) => {
  const t = json?.error?.message ?? json?.error?.code ?? json?.message
  return t ? `: ${scrub(String(t)).slice(0, 300)}` : ''
}

/** Ends an upload that cannot go on, with what the worker should do about it. */
class Stop extends Error {
  constructor(outcome, reason, retryAfter) { super(reason); this.result = { outcome, reason, retryAfterMs: retryAfter } }
}

/** @param {object} [options]  timings and fetch, injected by tests */
export function createMediakitProvider({
  retryDelaysMs = [1000, 3000, 8000],
  pollMs = 5000,
  pollMaxMs = 20_000,
  requestTimeoutMs = 60_000,
  uploadTimeoutMs = 10 * 60_000,
  waitMs = null,
  fetch: fetchImpl = (...a) => globalThis.fetch(...a),
} = {}) {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
  const { recordFile, pending, writeRecord, settle } = submissionRecords()
  /** Jobs being submitted by this process, so an overlapping create() does not send beside it. */
  const sending = new Set()

  /** One call with the key. Answers { res, json }; throws on a network failure or timeout. */
  async function send(conn, method, route, body) {
    try {
      const res = await fetchImpl(`${conn.base}/${route}`, {
        method,
        redirect: 'manual', // a redirect could take the key to another host
        headers: { Authorization: `Bearer ${conn.key}`, ...(body && { 'Content-Type': 'application/json' }) },
        ...(body && { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(requestTimeoutMs),
      })
      let json = null
      try { json = JSON.parse(await res.text()) } catch { /* not JSON, or cut off */ }
      return { res, json }
    } catch (e) {
      throw new Error(scrub(e?.name === 'TimeoutError' ? 'BytePlus did not answer in time' : `could not reach BytePlus (${e?.cause?.code ?? e?.message ?? e})`))
    }
  }

  /** What a refusal that made nothing means. */
  function refusal(res, json) {
    if (res.status === 401) return { outcome: 'blocked', reason: BAD_KEY }
    if (res.status === 403) return { outcome: 'blocked', reason: `BytePlus refused this account or key; check both in the BytePlus console${said(json)}` }
    if (res.status === 429) return { outcome: 'at_limit', retryAfterMs: retryAfterMs(res), reason: `BytePlus is at its limit for this account; it goes again shortly${said(json)}` }
    return { outcome: 'failed', reason: `BytePlus refused the upscale (HTTP ${res.status})${said(json)}` }
  }

  let readyKey = ''
  let readyAt = 0
  async function ready() {
    const conn = connection()
    if (conn.why) return { ok: false, reason: conn.why }
    const key = `${conn.base} ${conn.key}`
    if (key === readyKey && Date.now() - readyAt < 60_000) return { ok: true, reason: null }
    try {
      const { res, json } = await send(conn, 'GET', 'api/v1/tasks/amk-none')
      if (res.status === 401 || res.status === 403) return { ok: false, reason: refusal(res, json).reason }
      // "No such task" is the answer to a good key.
      if (!res.ok && res.status !== 404 && res.status !== 400) return { ok: false, reason: `BytePlus answered HTTP ${res.status}${said(json)}` }
      readyKey = key
      readyAt = Date.now()
      return { ok: true, reason: null }
    } catch (e) {
      return { ok: false, reason: e.message }
    }
  }

  async function estimate(_model, params) {
    const usd = upscalePrice(await mp4Info(params.video_references[0]), params)
    return Number.isFinite(usd)
      ? { amount: { unit: 'usd', value: usd }, raw: null, error: null }
      : { amount: null, raw: null, error: 'the length, size or frame rate of this video could not be read, so its price is not known' }
  }

  // ------------------------------------------------------------ upload

  /** What went up already: an attempt held after its upload does not send the file again. */
  const uploaded = new Map()
  async function upload(conn, file) {
    const name = path.basename(file)
    const before = uploaded.get(`${conn.mark} ${file}`)
    if (before && Date.now() - before.at < TOKEN_MS / 2) return before.id
    const type = CONTENT_TYPES[path.extname(file).toLowerCase()]
    if (!type) throw new Stop('failed', `BytePlus cannot take ${name}: only .mp4 and .mov videos can be upscaled`)
    const bytes = await fs.readFile(file)
    let why = ''
    for (let attempt = 0; attempt <= retryDelaysMs.length; attempt++) {
      if (attempt) await sleep(retryDelaysMs[attempt - 1])
      try {
        const { res, json } = await send(conn, 'POST', 'api/v1/tools-sync/request-media-upload-url', {})
        if (res.status >= 500) { why = `HTTP ${res.status}`; continue }
        if (!res.ok || json?.success === false) { const r = refusal(res, json); throw new Stop(r.outcome, r.reason, r.retryAfterMs) }
        const { file_id: id, upload_url: url, method = 'PUT', upload_headers: extra } = json?.result ?? {}
        if (!/^mediakit:\/\/\S+$/.test(id ?? '') || !safeUrl(conn, url)) throw new Stop('failed', 'BytePlus gave an upload address that cannot be used')
        const headers = { 'Content-Type': type, ...Object.fromEntries((Array.isArray(extra) ? extra : []).map((h) => [h.key, h.value])) }
        // The address is signed by itself: the key never goes there.
        const put = await fetchImpl(url, { method, headers, body: bytes, redirect: 'manual', signal: AbortSignal.timeout(uploadTimeoutMs) })
        if (put.ok) {
          uploaded.set(`${conn.mark} ${file}`, { id, at: Date.now() })
          return id
        }
        why = `HTTP ${put.status}`
      } catch (e) {
        if (e instanceof Stop) throw e
        why = e.message
      }
    }
    throw new Stop('at_limit', `uploading ${name} to BytePlus did not work (${why}); it is tried again shortly`)
  }

  /** A sandbox stays on this computer; the real service hands out https. */
  function safeUrl(conn, u) {
    try {
      const url = new URL(u)
      return conn.sandbox ? LOOPBACK.includes(url.hostname) : url.protocol === 'https:'
    } catch { return false }
  }

  // ------------------------------------------------------------ upscale

  /** POST the recorded request until it is known to be accepted or refused: { taskId } or { done }. */
  async function submit(conn, record, replay) {
    let ambiguous = replay
    let why = 'no answer'
    for (let attempt = 0; attempt <= retryDelaysMs.length; attempt++) {
      if (attempt) await sleep(retryDelaysMs[attempt - 1])
      let out
      try { out = await send(conn, 'POST', record.endpoint, record.body) } catch (e) {
        ambiguous = true
        why = e.message
        continue
      }
      const { res, json } = out
      if (res.ok && json?.success !== false && TASK_ID_RX.test(json?.task_id ?? '')) return { taskId: json.task_id }
      if ((res.status >= 400 && res.status < 500) || (res.ok && json?.success === false)) {
        const r = refusal(res, json)
        if (!ambiguous) await settle(record.jobId)
        else if (r.outcome === 'failed') {
          r.reason += ' (an earlier attempt may have been accepted: check the BytePlus console)'
          r.keepRecord = true
        }
        return { done: result(r.outcome, { ...r, raw: json }) }
      }
      ambiguous = true
      why = res.ok ? 'the answer had no task id' : `HTTP ${res.status}`
    }
    return { done: result('unsure', { reason: `BytePlus may or may not have accepted this upscale (${why}); it is sent again with the same token, so it cannot be bought twice` }) }
  }

  /** Watch a task to its end. */
  async function poll(conn, id, { cfg, killMs } = {}) {
    const limit = waitMs ?? durationMs(cfg?.api?.waitTimeout) ?? killMs ?? 60 * 60_000
    const deadline = Date.now() + limit
    let delay = pollMs
    let unknown = 0
    let status = null
    let trouble = ''
    for (;;) {
      let pause = delay
      try {
        const { res, json } = await send(conn, 'GET', `api/v1/tasks/${encodeURIComponent(id)}`)
        if (res.status === 401 || res.status === 403) return result('blocked', { id, status, reason: refusal(res, json).reason })
        if (res.status === 404) {
          // Just accepted, it may not be visible yet; still unknown after that, it is not coming.
          if (++unknown >= 5) return result('timed_out', { id, raw: json, reason: `BytePlus does not know task ${id} for this key; check the BytePlus console, or put the key it was sent with back` })
        } else if (res.ok && typeof json?.status === 'string') {
          unknown = 0
          trouble = ''
          status = json.status.toLowerCase()
          if (status === 'completed') {
            const url = json.result?.video_url
            return safeUrl(conn, url)
              ? result('completed', { id, urls: [url], status, raw: json })
              : result('no_result', { id, status, raw: json, reason: 'BytePlus returned no file (status: completed)' })
          }
          if (status === 'failed') return result('failed', { id, status, raw: json, reason: `BytePlus could not upscale it${said(json)}` })
        } else {
          trouble = `HTTP ${res.status}`
          if (res.status === 429) pause = Math.max(pause, retryAfterMs(res) ?? 0)
        }
      } catch (e) {
        trouble = e.message
      }
      const left = deadline - Date.now()
      if (left <= 0) return result('timed_out', { id, status, reason: `BytePlus did not finish in time; it may still complete and be charged${trouble ? ` (last answer: ${trouble})` : ''}` })
      await sleep(Math.min(pause, left))
      delay = Math.min(delay * 1.5, pollMaxMs)
    }
  }

  async function create({ jobId, params, cfg, killMs } = {}) {
    if (sending.has(jobId)) return result('unsure', { reason: SENDING })
    sending.add(jobId)
    let record = null
    try {
      const conn = connection()
      if (conn.why) return result('blocked', { reason: conn.why })
      record = await pending(jobId)
      if (record?.state === 'damaged') {
        return result('unsure', { reason: `the submission record queue/api/${jobId}.json is damaged, so it is not known whether this upscale was bought: check the BytePlus console, then delete the file to run it` })
      }
      const replay = Boolean(record)
      if (record?.state === 'submitting') {
        // A token only protects within one account, and for a day.
        if (record.sentWith !== conn.mark) {
          return result('blocked', { reason: `this upscale was sent with a different BytePlus key, and it is not known whether it was accepted: put that key back, or if that account's console does not show it, delete queue/api/${jobId}.json to send it with this one` })
        }
        if (Date.now() - Date.parse(record.createdAt) > TOKEN_MS) {
          return result('blocked', { reason: `it is not known whether BytePlus accepted this upscale a day ago, and sending it again could buy it twice: check the BytePlus console, and if it is not there, delete queue/api/${jobId}.json to send it` })
        }
      }
      if (!record) {
        const { video_references: [file], ...settings } = params
        const key = randomUUID()
        const body = { ...settings, video_url: await upload(conn, file), client_token: key }
        record = { jobId, key, endpoint: ENDPOINT, body, state: 'submitting', requestId: null, statusUrl: null, sentWith: conn.mark, createdAt: new Date().toISOString() }
        let first
        try { first = await writeRecord(record, { exclusive: true }) } catch (e) {
          record = null
          return result('blocked', { reason: `could not save the submission record, so nothing was sent (${e.code ?? e.message})` })
        }
        if (!first) return result('unsure', { reason: SENDING }) // another process got there first: theirs is the one purchase
      }
      if (record.state !== 'accepted') {
        const sent = await submit(conn, record, replay)
        if (sent.done) return sent.done
        record = { ...record, state: 'accepted', requestId: sent.taskId }
        // Not saved: the record still says submitting, and a repeat returns this same task.
        await writeRecord(record).catch(() => {})
      }
      return await poll(conn, record.requestId, { cfg, killMs })
    } catch (e) {
      if (e instanceof Stop) return result(e.result.outcome, e.result)
      return record
        ? result('unsure', { id: record.requestId ?? null, reason: `something went wrong while this upscale was at BytePlus (${e.message}); it is picked up again` })
        : result('failed', { reason: String(e.message) })
    } finally {
      sending.delete(jobId)
    }
  }

  async function fetchById(id, opts = {}) {
    const conn = connection()
    if (conn.why) return result('blocked', { id, reason: conn.why })
    return poll(conn, id, opts)
  }

  return {
    name: 'api', unit: 'usd', service: 'BytePlus', ready, estimate, create, fetchById,
    findLanded: async () => null, pending, settle, recordFile, account: ready,
  }
}

export const mediakit = createMediakitProvider()
