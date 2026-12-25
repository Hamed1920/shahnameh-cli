import fs from 'node:fs/promises'
import fsSync from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { cliProblem, hfJson } from './hf.mjs'
import { acquireFileLock, releaseFileLock } from './locks.mjs'
import { parseDurationProbe, summarizeModel } from './model-schema.mjs'

/**
 * The Higgsfield model catalogue: every image and video model the account can
 * run, with the params each one takes. Fetched from `model list` and `model get`
 * rather than kept by hand, so a model Higgsfield adds is selectable without a
 * code change.
 *
 * One file for the whole system (every project spends from the same account),
 * tracked in git so a panel on another machine can draw its pickers. The panel
 * imports it (lib/models.ts); workers read it here.
 *
 * A worker running against the stub CLI (SHM_HIGGSFIELD_JS) keeps its own copy
 * beside the sandbox projects, so a test run can never replace the real list
 * with the stub's four-model fixture.
 *
 * The API has its own list, API_CATALOG.json, asked for with provider 'api'. It
 * is built from the public docs by scripts/build-api-catalog.mjs and committed:
 * the API has no list endpoint, so nothing here ever fetches or writes it.
 */

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REAL = path.resolve(HERE, '..', 'MODEL_CATALOG.json')
const API = path.resolve(HERE, '..', 'API_CATALOG.json')

export const CATALOG_KINDS = ['image', 'video']
export const CATALOG_MAX_AGE_MS = 24 * 3600_000

export function catalogPath(provider = 'cli') {
  if (provider === 'api') return API
  if (provider !== 'cli') throw new Error(`unknown provider '${provider}'`)
  if (process.env.SHM_MODEL_CATALOG) return path.resolve(process.env.SHM_MODEL_CATALOG)
  if (process.env.SHM_HIGGSFIELD_JS) {
    const dir = process.env.SHM_PROJECTS ?? (process.env.SHM_ROOT ? path.dirname(path.resolve(process.env.SHM_ROOT)) : HERE)
    return path.join(dir, '.model-catalog.json')
  }
  return REAL
}

const caches = { cli: { catalog: null, mtime: 0 }, api: { catalog: null, mtime: 0 } }

/** The provider's catalogue, or null before the first fetch. Re-read when the file changes. */
export function loadCatalog(provider = 'cli') {
  const file = catalogPath(provider)
  const cache = caches[provider]
  let mtime = 0
  try { mtime = fsSync.statSync(/*turbopackIgnore: true*/ file).mtimeMs } catch { return cache.catalog }
  if (cache.catalog && mtime === cache.mtime) return cache.catalog
  try {
    cache.catalog = JSON.parse(fsSync.readFileSync(/*turbopackIgnore: true*/ file, 'utf8'))
    cache.mtime = mtime
  } catch { /* a torn write: keep the last good copy */ }
  return cache.catalog
}

export function catalogAge(provider = 'cli') {
  const at = Date.parse(loadCatalog(provider)?.fetchedAt ?? '')
  return Number.isFinite(at) ? Date.now() - at : Infinity
}

/**
 * Higgsfield's `model get` gives a duration as a bare integer; the limits only show in `generate cost`
 * validation errors. Two free calls (duration 1 and 999) read them. Returns { min?, max? }; a failed or
 * odd answer leaves the bound out and never throws.
 */
export async function probeDurationBounds(model) {
  const out = {}
  for (const d of [1, 999]) {
    try {
      const r = await hfJson(['generate', 'cost', model, '--prompt', 'x', '--duration', String(d)], { timeoutMs: 60_000 })
      if (r.code === 0) continue // accepted: no bound on this side
      Object.assign(out, parseDurationProbe(`${r.stderr}\n${r.stdout}`))
    } catch { /* leave it unset */ }
  }
  return out
}

/** Give a video model's unlisted, unbounded duration the bounds a probe finds, else the previous catalogue's. */
async function withDurationBounds(entry, previous) {
  const dur = entry.type === 'video' ? entry.params.find((p) => p.name === 'duration') : null
  if (!dur || dur.enum || dur.min !== undefined || dur.max !== undefined) return entry
  const probed = await probeDurationBounds(entry.job_type)
  const prev = previous?.params?.find((p) => p.name === 'duration')
  const min = probed.min ?? prev?.min
  const max = probed.max ?? prev?.max
  if (min !== undefined) dur.min = min
  if (max !== undefined) dur.max = max
  return entry
}

/**
 * Fetch the list and every image/video model's params. Returns
 * { ok, count, skipped, error }. Writes nothing unless the list came back, and
 * keeps a model's previous entry when its `model get` fails, so one flaky call
 * cannot drop a model the account has.
 */
export async function refreshCatalog({ lockDir, log = async () => {} } = {}) {
  // This writes the CLI's list only. SHM_MODEL_CATALOG must not be able to aim it at the committed API one.
  if (path.relative(catalogPath(), API) === '') return { ok: false, error: 'the API catalogue is not fetched from the CLI' }
  const lock = path.join(lockDir ?? path.dirname(catalogPath()), '.catalog.lock')
  if (!(await acquireFileLock(lock, { note: 'model catalogue refresh' }))) return { ok: false, error: 'another worker is refreshing' }
  try {
    const list = await hfJson(['model', 'list'], { timeoutMs: 120_000 })
    if (list.code !== 0 || !Array.isArray(list.json)) {
      return { ok: false, error: `the model list could not be fetched: ${cliProblem(list.stderr || list.stdout)}` }
    }
    const previous = loadCatalog()?.models ?? {}
    const wanted = list.json.filter((m) => CATALOG_KINDS.includes(m.type))
    const models = {}
    const skipped = []
    // A few at a time: 70 sequential calls take minutes, 70 at once is rude.
    for (let i = 0; i < wanted.length; i += 8) {
      await Promise.all(wanted.slice(i, i + 8).map(async (m) => {
        const r = await hfJson(['model', 'get', m.job_type], { timeoutMs: 60_000 })
        if (r.code === 0 && r.json && Array.isArray(r.json.params)) {
          const entry = summarizeModel({ ...r.json, type: r.json.type ?? m.type, display_name: r.json.display_name ?? m.display_name })
          models[m.job_type] = await withDurationBounds(entry, previous[m.job_type])
        } else if (previous[m.job_type]) {
          models[m.job_type] = previous[m.job_type]
          skipped.push(m.job_type)
        } else {
          skipped.push(m.job_type)
        }
      }))
    }
    const sorted = Object.fromEntries(Object.entries(models).sort(([a], [b]) => a.localeCompare(b)))
    const file = catalogPath()
    const tmp = `${file}.tmp`
    await fs.writeFile(tmp, JSON.stringify({
      _comment: 'Written by the worker from `higgsfield model list` / `model get` (worker/lib/models.mjs). Do not edit by hand; refresh from the Prompts page or restart a worker once it is a day old.',
      fetchedAt: new Date().toISOString(),
      models: sorted,
    }, null, 1) + '\n')
    await fs.rename(tmp, file)
    const usable = Object.values(sorted).filter((m) => m.usable).length
    await log(`MODELS refreshed: ${Object.keys(sorted).length} image/video models, ${usable} usable from a prompt${skipped.length ? `; kept or skipped ${skipped.join(', ')}` : ''}`)
    return { ok: true, count: Object.keys(sorted).length, usable, skipped }
  } finally {
    await releaseFileLock(lock)
  }
}

/** Refresh when missing or older than a day. Never throws: a stale list is better than no worker. */
export async function ensureFreshCatalog(opts = {}) {
  if (catalogAge() < CATALOG_MAX_AGE_MS) return { ok: true, fresh: true }
  try { return await refreshCatalog(opts) } catch (e) { return { ok: false, error: e.message } }
}
