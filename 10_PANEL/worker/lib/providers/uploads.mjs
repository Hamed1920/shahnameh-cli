/**
 * Local reference files -> URLs the Higgsfield API can read.
 *
 * POST /files/generate-upload-url, then PUT the bytes to the presigned URL it
 * returns. The PUT goes to a storage host, so it never carries the API key.
 *
 * The URL is remembered by the API it came from and the file's hash and type, for
 * five days (Higgsfield deletes an upload within seven), so the same reference
 * used by a batch of jobs is sent once, and a fake API's address never reaches
 * the real one. The cache is only a saving: a damaged one is ignored.
 */
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

export const UPLOAD_CACHE_MS = 5 * 24 * 3600_000

/** Why an upload did not happen, as the outcome the job should get. Nothing has been bought. */
export class UploadError extends Error {
  constructor(outcome, reason, { retryAfterMs } = {}) {
    super(reason)
    this.name = 'UploadError'
    this.outcome = outcome
    this.retryAfterMs = retryAfterMs
  }
}

/** The content type from the file's first bytes, never from its name. null when not recognised. */
export function sniffType(bytes) {
  const at = (from, to) => bytes.subarray(from, to).toString('latin1')
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg'
  if (at(0, 8) === '\x89PNG\r\n\x1a\n') return 'image/png'
  if (at(0, 4) === 'GIF8') return 'image/gif'
  if (at(0, 4) === 'RIFF' && at(8, 12) === 'WEBP') return 'image/webp'
  if (at(0, 4) === 'RIFF' && at(8, 12) === 'WAVE') return 'audio/wav'
  // MP3: an ID3 tag, or a bare MPEG frame header.
  if (at(0, 3) === 'ID3' || (bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0 && (bytes[1] & 0x06) !== 0)) return 'audio/mpeg'
  if (at(4, 8) === 'ftyp') {
    const brand = at(8, 12)
    if (/^M4[AB] /.test(brand)) return 'audio/mp4'
    if (/^(heic|heix|mif1|avif|qt {2})$/.test(brand)) return null
    return 'video/mp4'
  }
  return null
}

/** What each kind of reference parameter may be given. */
const ACCEPTS = {
  image: ['image/jpeg', 'image/png', 'image/webp', 'image/gif'],
  audio: ['audio/wav'],
  video: ['video/mp4'],
}

/** A file read and checked: { bytes, type }. */
export function readReference(file, kind) {
  const name = path.basename(file)
  let bytes
  try {
    bytes = fs.readFileSync(file)
  } catch (e) {
    throw new UploadError('failed', `the reference ${name} could not be read (${e.code ?? e.message})`)
  }
  if (bytes.subarray(0, 40).toString('latin1').startsWith('version https://git-lfs')) {
    throw new UploadError('blocked', `${name} has not been downloaded on this computer: run git lfs pull`)
  }
  const type = sniffType(bytes)
  if (kind === 'audio' && (type === 'audio/mpeg' || type === 'audio/mp4' || type === 'video/mp4')) {
    throw new UploadError('failed', `${name} is an MP3 or M4A recording: the Higgsfield API takes only WAV`)
  }
  if (!ACCEPTS[kind].includes(type)) {
    throw new UploadError('failed', `${name} is not a file type the Higgsfield API takes as ${kind === 'audio' ? 'audio (WAV)' : kind === 'video' ? 'video (MP4)' : 'an image (JPEG, PNG, WebP or GIF)'}`)
  }
  return { bytes, type }
}

function readCache(file) {
  try {
    const json = JSON.parse(fs.readFileSync(file, 'utf8'))
    return json && typeof json === 'object' && !Array.isArray(json) ? json : {}
  } catch { return {} }
}

// Read, change and write with no await between, so parallel jobs cannot drop each other's entry.
function writeCache(file, key, entry, now) {
  try {
    const cache = readCache(file)
    for (const [k, v] of Object.entries(cache)) {
      if (!(now - v?.at < UPLOAD_CACHE_MS)) delete cache[k]
    }
    cache[key] = entry
    fs.mkdirSync(path.dirname(file), { recursive: true })
    const tmp = `${file}.${process.pid}.tmp`
    fs.writeFileSync(tmp, JSON.stringify(cache, null, 2) + '\n')
    fs.renameSync(tmp, file)
  } catch { /* the next job uploads again */ }
}

/**
 * The public URL for a local file.
 *
 * @param {string} file
 * @param {object} ctx
 * @param {'image'|'audio'|'video'} ctx.kind
 * @param {string} ctx.cacheFile
 * @param {string} ctx.base  the API the URL is good for
 * @param {(type: string) => Promise<{public_url: string, upload_url: string, upload_headers: object}>} ctx.createUrl  authorized
 * @param {(url: string, init: object) => Promise<Response>} ctx.put  must add no credentials
 * @param {number[]} ctx.retryDelaysMs
 * @param {(ms: number) => Promise<void>} ctx.sleep
 */
export async function uploadReference(file, { kind, cacheFile, base, createUrl, put, retryDelaysMs, sleep }) {
  const { bytes, type } = readReference(file, kind)
  const key = `${base} ${createHash('sha256').update(bytes).digest('hex')}:${type}`
  const hit = readCache(cacheFile)[key]
  if (typeof hit?.url === 'string' && Date.now() - hit.at < UPLOAD_CACHE_MS) return hit.url

  const name = path.basename(file)
  let why = ''
  for (let attempt = 0; attempt <= retryDelaysMs.length; attempt++) {
    if (attempt) await sleep(retryDelaysMs[attempt - 1])
    // A fresh presigned URL each time: an old one may be what failed.
    const target = await createUrl(type)
    const headers = Object.fromEntries(Object.entries(target.upload_headers ?? {})
      .filter(([k]) => k.toLowerCase() !== 'authorization'))
    try {
      const res = await put(target.upload_url, { method: 'PUT', headers, body: bytes })
      if (res.ok) {
        writeCache(cacheFile, key, { url: target.public_url, at: Date.now() }, Date.now())
        return target.public_url
      }
      why = `HTTP ${res.status}`
    } catch (e) {
      why = e?.name === 'TimeoutError' ? 'timed out' : 'the connection failed'
    }
  }
  throw new UploadError('at_limit', `uploading ${name} did not work (${why}); it is tried again shortly`)
}
