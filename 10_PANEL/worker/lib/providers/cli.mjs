/**
 * The Higgsfield CLI as a provider: a thin adapter over ../hf.mjs.
 *
 * It only moves the decisions worker.mjs used to make about a CLI answer (was
 * anything made, did it time out, is there a file) into one Result, so the CLI
 * and the API can be handled alike. The argv, the reasons and the ledger values
 * stay exactly what they were.
 *
 * @typedef {'completed'|'no_result'|'at_limit'|'blocked'|'unsure'|'timed_out'|'failed'} Outcome
 *
 * @typedef {object} Result
 * @property {Outcome} outcome      the CLI never answers 'blocked' or 'unsure'
 * @property {string|null} id       Higgsfield job id. On success it falls back to local_<time>;
 *                                  otherwise null means no job id came back, so nothing is known
 *                                  to have been made (the worker's cue to look for a landed job).
 * @property {string[]} urls        deliverables; non-empty only when completed
 * @property {string|null} status   the job status the CLI reported, when it finished without a file
 * @property {string|null} reason   what to show a person; null when completed
 * @property {*} raw                the CLI's JSON, or its stdout when there is none: what goes into
 *                                  the sidecar's rawResponse and raw-response.json
 * @property {string} stderr        for the worker's FAIL log line
 * @property {number} exitCode      the CLI's exit code (-1: killed or not run), for the same line
 */
import {
  cliProblem, cliReady, estimateCost, extractJobId, extractResultUrls, hfJson, paramsToArgs,
} from '../hf.mjs'

/** Higgsfield refused because this account is already at its parallel limit: nothing was made. */
export const AT_LIMIT_RX = /concurren|too many (?:requests|jobs|generations|tasks)|rate.?limit|\b429\b|parallel/i
export const AT_LIMIT_REASON = 'Higgsfield is running as many generations as this account allows; it starts when one finishes'
const TIMED_OUT_RX = /\[worker\] timed out|timed out waiting|wait(?:ing)? timeout (?:reached|exceeded)|deadline exceeded/i
const TERMINAL = ['completed', 'failed', 'nsfw', 'canceled', 'cancelled']

/** "25m", "90s", "1h" -> milliseconds; null when unreadable. */
export function durationMs(text) {
  const m = String(text ?? '').trim().match(/^(\d+(?:\.\d+)?)\s*(ms|s|m|h)?$/i)
  if (!m) return null
  const unit = { ms: 1, s: 1000, m: 60_000, h: 3_600_000 }[(m[2] ?? 's').toLowerCase()]
  return Number(m[1]) * unit
}

/**
 * How long to let `generate create --wait` run before killing it. Longer than the
 * CLI's own --wait-timeout, so the CLI reports its timeout (with the job id)
 * rather than being killed first and leaving a job that may still be charged unrecorded.
 */
export const generateKillMs = (cfg) => (durationMs(cfg?.waitTimeout) ?? 25 * 60_000) + 5 * 60_000

/** The argv of one generation. */
export const createArgs = (model, params, cfg) => [
  'generate', 'create', model,
  ...paramsToArgs(params),
  '--wait', '--wait-timeout', cfg.waitTimeout, '--wait-interval', cfg.waitInterval,
]

/** What a finished CLI call means. `adopting`: the job already existed, so it is never "at limit". */
function toResult(res, { cfg, adopting }) {
  const stderr = res.stderr ?? ''
  const base = { urls: [], status: null, reason: null, raw: res.json ?? res.stdout, stderr, exitCode: res.code }

  if (res.code !== 0) {
    const id = extractJobId(res.json)
    if (!adopting && !id && AT_LIMIT_RX.test(`${stderr} ${res.stdout ?? ''}`)) {
      return { ...base, outcome: 'at_limit', id: null, reason: AT_LIMIT_REASON }
    }
    if (TIMED_OUT_RX.test(stderr)) {
      return { ...base, outcome: 'timed_out', id, reason: `Higgsfield did not finish within ${cfg?.waitTimeout}; it may still complete and be charged` }
    }
    return { ...base, outcome: 'failed', id, reason: cliProblem(stderr || res.stdout) }
  }

  const id = extractJobId(res.json) ?? `local_${Date.now().toString(36)}`
  const urls = extractResultUrls(res.json)
  if (urls.length > 0) return { ...base, outcome: 'completed', id, urls }
  const status = [res.json].flat().map((j) => j?.status).filter(Boolean).join(', ') || null
  return { ...base, outcome: 'no_result', id, status, reason: `Higgsfield returned no file${status ? ` (status: ${status})` : ''}` }
}

/** `entry` is not needed: the CLI takes the catalogue's param names as they are. */
async function estimate(model, params) {
  const { credits, raw, error } = await estimateCost(model, params)
  return { amount: credits == null ? null : { unit: 'credits', value: credits }, raw, error }
}

/**
 * Create a job and wait for it. `onSubmitted` is never called: the CLI only names
 * the job once it has ended. `jobId` and `entry` are the API's concern.
 */
async function create({ model, params, cfg, killMs = generateKillMs(cfg) }) {
  const res = await hfJson(createArgs(model, params, cfg), { timeoutMs: killMs })
  return toResult(res, { cfg, adopting: false })
}

/** A job the worker did not create itself this time (adopted): its result, waiting if it is still running. */
async function fetchById(id, { cfg, killMs = generateKillMs(cfg) } = {}) {
  let res = await hfJson(['generate', 'get', id], { timeoutMs: 60_000 })
  const status = String(res.json?.status ?? '').toLowerCase()
  if (res.code === 0 && !TERMINAL.includes(status)) {
    res = await hfJson(['generate', 'wait', id, '--timeout', cfg.waitTimeout, '--interval', cfg.waitInterval], { timeoutMs: killMs })
  }
  return toResult(res, { cfg, adopting: true })
}

/**
 * A create that errored can still have reached Higgsfield: a 503 or a dropped
 * response after the job was accepted leaves a job made and charged that the
 * worker never heard about (2026-09-28, EP014 SC014). Look for it: the same
 * model, the exact prompt sent, created since the attempt began, and not in
 * `knownIds` (the ledger's hf_job_id values). The caller must read those fresh,
 * just before this call: a row written since an older read would look like an
 * unrecorded job and be adopted a second time, so there is no default and a
 * missing list throws. Returns { id }, or null. Also throws
 * when it could not look: that is not "nothing landed" (2026-10-16, EP015 SC011,
 * a session that expired mid-create hid a finished take).
 */
async function findLanded({ model, prompt, sinceMs, knownIds }) {
  if (!knownIds) throw new Error('findLanded needs knownIds, read fresh from the ledger')
  const list = await hfJson(['generate', 'list'], { timeoutMs: 60_000 })
  if (list.code !== 0) throw new Error(cliProblem(list.stderr || list.stdout))
  const raw = list.json
  const items = Array.isArray(raw) ? raw : (raw?.items ?? raw?.jobs ?? raw?.data ?? [])
  const known = new Set(knownIds)
  const want = String(prompt ?? '').trim()
  const found = items.find((j) => j?.id && !known.has(j.id) && j.job_type === model
    && Date.parse(j.created_at) >= sinceMs - 15_000
    && String(j.params?.prompt ?? '').trim() === want)
  return found ? { id: found.id } : null
}

// The CLI keeps no submission record of its own: nothing to resume or forget.
async function pending() { return null }
async function settle() {}

/** Which account the CLI is signed into and how many credits it has left (`account status`). */
async function account() {
  try {
    const r = await hfJson(['account', 'status'], { timeoutMs: 20_000 })
    const j = r.json
    if (r.code === 0 && j && typeof j.email === 'string') {
      return {
        ok: true,
        provider: 'cli',
        label: j.email,
        plan: typeof j.subscription_plan_type === 'string' ? j.subscription_plan_type : null,
        credits: typeof j.credits === 'number' ? j.credits : null,
      }
    }
    return { ok: false, provider: 'cli', reason: cliProblem(r.stderr || r.stdout) }
  } catch (e) {
    return { ok: false, provider: 'cli', reason: String(e?.message ?? e).slice(0, 200) }
  }
}

export const cli = {
  name: 'cli',
  unit: 'credits',
  ready: cliReady,
  estimate,
  create,
  fetchById,
  findLanded,
  pending,
  settle,
  account,
}

export default cli
