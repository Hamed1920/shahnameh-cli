#!/usr/bin/env node
/**
 * Film Making for Dummies generation worker. One per project.
 *
 * Single writer for asset files and the CSV registries. Does six things:
 *   1. drains QUEUE.jsonl  -> higgsfield generate -> download to _staging
 *   2. acts on REVIEW_LOG.jsonl verdicts -> promote or reject
 *   3. builds revision jobs from denials, with approved learnings applied
 *   4. applies References-page requests from INDEX_OPS.jsonl, every few seconds
 *   5. validates, prices and (once approved) queues Prompts-page batches and
 *      Regenerate requests from JOB_REQUESTS.jsonl, every few seconds
 *   6. records everything in JOB_LEDGER.csv and queue/state.json
 *
 * Usage (the panel starts one per project with SHM_ROOT set; by hand, name the project):
 *   node worker/worker.mjs --project <slug>            watch loop
 *   node worker/worker.mjs --project <slug> --once     one pass, then exit
 *   node worker/worker.mjs --project <slug> --dry-run  plan and price only, generate nothing
 *
 * The panel can ask a running worker to stop by creating queue/worker.stop;
 * the worker finishes the job in hand, then exits and releases its lock.
 */
import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  GENERATE_LOCK, GENERATE_SLOTS_DIR, P, PROJECT, ROOT, appendJsonl, currentShotId, loadEntities, log, processedAnywhere, readCsv, readJsonl, rel,
  readState, resolveRef, shotFolder, spentWithin, stateStartProblem, writeCsv, writeState,
} from './lib/project.mjs'
import { acquireFileLock, holdsLock, lockIsStale, readLock, releaseFileLock } from './lib/locks.mjs'
import { MACHINE, OLD_PANEL, ownerOf } from './lib/machine.mjs'
import { cliProblem, cliReady, estimateCost, extractJobId, extractResultUrls, hfJson, paramsToArgs } from './lib/hf.mjs'
import { FilingError, checkUploads, discard, fileUpload, promote, reject, reopen } from './lib/promote.mjs'
import { runIndexOps } from './lib/index-ops.mjs'
import { planJob } from './lib/plan.mjs'
import { looksLikeWholePrompt } from './lib/note-shape.mjs'
import { hasDraftStage, isVideoModel, newJobId, stageResolution } from './lib/batch.mjs'
import { modelEntry, soundOf } from './lib/model-schema.mjs'
import { buildFinalJob, shouldQueueFinal } from './lib/final-job.mjs'
import { ensureFreshCatalog, loadCatalog } from './lib/models.mjs'
import { configure as configureRequests, configureRunning, priceBatches, priceStudioTries, runJobRequests } from './lib/job-requests.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const argv = process.argv.slice(2)
const ONCE = argv.includes('--once')
const DRY = argv.includes('--dry-run')

const cfg = JSON.parse(await fs.readFile(path.join(HERE, 'config.json'), 'utf8'))
configureRequests(cfg)
configureRunning((jobId) => inFlight.has(jobId))

const LEDGER_HEADER = [
  'job_id', 'content_hash', 'author', 'type', 'target', 'resolved_target', 'variant',
  'engine', 'state', 'ingested', 'source_file', 'parent_job_id', 'hf_job_id', 'attempt', 'cost',
  // Which machine spent it, on its own Higgsfield account: the ceiling counts only its own rows.
  'machine',
]

// ---------------------------------------------------------------- helpers

/** This project's worker lock. The panel reads the pid in it to show the worker as running. */
const acquireLock = () => acquireFileLock(P.lock, {
  onReclaim: (held) => log(`reclaiming stale lock from pid ${held || 'unknown'}`),
})
const releaseLock = () => releaseFileLock(P.lock)

/**
 * Another process took this project's lock: two workers would each generate every
 * queued job (2026-12-06: five workers after five sleeps of the laptop, five paid
 * takes of every shot). Start nothing more, let what is in flight finish (it is
 * paid for), and exit. The state file is left to the worker that holds the lock.
 * A lock file that is simply gone is taken back instead.
 */
let quitting = false
async function lockLost() {
  if (quitting) return true
  if (await holdsLock(P.lock)) return false
  if (!(await readLock(P.lock)) && (await acquireLock())) return false
  quitting = true
  const held = await readLock(P.lock)
  await log(`LOCK LOST: pid ${held?.pid ?? 'unknown'} holds this project's worker lock, not this worker (pid ${process.pid}). Starting nothing more; finishing ${inFlight.size} generation(s) in flight, then exiting.`)
  await settleInFlight()
  await exclusive(async () => {})
  await releaseGenerateLock()
  await releaseAllSlots()
  process.exit(0)
}

/** The panel asked this worker to stop. Checked between jobs, never mid-generation. */
async function stopRequested() {
  try { await fs.access(P.stopFlag); return true } catch { return false }
}
async function stopNow(where) {
  // Generations in flight are paid for: let them finish and be filed first.
  await settleInFlight()
  // Never between the file moves and the registry write of an index change
  // (lib/tx.mjs): wait for whatever holds the registry lock to finish.
  await exclusive(async () => {})
  await log(`worker stopping: panel request (${where})`)
  if (state) await writeState(state)
  await releaseGenerateLock()
  await releaseAllSlots()
  await releaseLock()
  process.exit(0)
}

/**
 * The project was deleted under this worker. Stop without writing anything:
 * state or a log line would recreate files in a folder being removed, and the
 * open handles are what make Windows refuse to delete it, leaving a husk that
 * blocks a new project of the same name.
 */
async function projectGone() {
  try { await fs.access(path.join(ROOT, 'project.json')); return false } catch { return true }
}
async function exitGone() {
  console.error(`project.json is gone from ${ROOT}; worker exiting`)
  await releaseGenerateLock()
  await releaseAllSlots()
  await releaseLock()
  process.exit(0)
}

async function ledgerAppend(entry) {
  const { header, rows } = await readCsv(P.ledger)
  const h = header.length ? [...new Set([...header, ...LEDGER_HEADER])] : LEDGER_HEADER
  rows.push(entry)
  await writeCsv(P.ledger, rows, h)
}

async function download(url, dest) {
  const res = await fetch(url)
  if (!res.ok) throw new Error(`download ${res.status} ${res.statusText}`)
  const buf = Buffer.from(await res.arrayBuffer())
  await fs.writeFile(dest, buf)
  return buf.length
}

function extFromUrl(url, fallback = '.png') {
  const m = String(url).split('?')[0].match(/\.(png|jpe?g|webp|gif|mp4|mov|webm)$/i)
  return m ? m[0].toLowerCase() : fallback
}

const ledgerType = (model) => (isVideoModel(model) ? 'generate.video' : 'generate.image')

/** "25m", "90s", "1h" -> milliseconds; null when unreadable. */
function durationMs(text) {
  const m = String(text ?? '').trim().match(/^(\d+(?:\.\d+)?)\s*(ms|s|m|h)?$/i)
  if (!m) return null
  const unit = { ms: 1, s: 1000, m: 60_000, h: 3_600_000 }[(m[2] ?? 's').toLowerCase()]
  return Number(m[1]) * unit
}

/**
 * How long the worker lets `generate create --wait` run before killing it. Longer
 * than the CLI's own --wait-timeout, so the CLI reports its timeout (with the job id)
 * rather than being killed first and leaving a job that may still be charged unrecorded.
 */
const GENERATE_KILL_MS = (durationMs(cfg.waitTimeout) ?? 25 * 60_000) + 5 * 60_000

/**
 * Why a job ended without a take, kept in state.failedJobs so the Queue page, the
 * prompt library and the studio can say so instead of just "failed".
 */
function recordFailure(state, jobId, reason) {
  state.failedJobs = { ...(state.failedJobs ?? {}), [jobId]: { reason, at: new Date().toISOString() } }
}

/**
 * A create that errored can still have reached Higgsfield: a 503 or a dropped
 * response after the job was accepted leaves a job made and charged that the
 * worker never heard about (2026-09-28, EP014 SC014). Look for it: the same
 * model, the exact prompt sent, created since the attempt began, and in no
 * ledger row yet. Returns the Higgsfield job, or null. Throws when it could not
 * look: that is not "nothing landed" (2026-10-16, EP015 SC011, a session that
 * expired mid-create hid a finished take), so the caller looks again later.
 */
async function findLanded(model, prompt, sinceMs) {
  const list = await hfJson(['generate', 'list'], { timeoutMs: 60_000 })
  if (list.code !== 0) throw new Error(cliProblem(list.stderr || list.stdout))
  const raw = list.json
  const items = Array.isArray(raw) ? raw : (raw?.items ?? raw?.jobs ?? raw?.data ?? [])
  const { rows } = await readCsv(P.ledger)
  const known = new Set(rows.map((r) => r.hf_job_id).filter(Boolean))
  const want = String(prompt ?? '').trim()
  return items.find((j) => j?.id && !known.has(j.id) && j.job_type === model
    && Date.parse(j.created_at) >= sinceMs - 15_000
    && String(j.params?.prompt ?? '').trim() === want) ?? null
}

/** A Higgsfield job the worker did not create itself this time (adopted): its result, waiting if it is still running. */
async function fetchLanded(hfJobId) {
  const got = await hfJson(['generate', 'get', hfJobId], { timeoutMs: 60_000 })
  const status = String(got.json?.status ?? '').toLowerCase()
  if (got.code !== 0 || ['completed', 'failed', 'nsfw', 'canceled', 'cancelled'].includes(status)) return got
  return hfJson(['generate', 'wait', hfJobId, '--timeout', cfg.waitTimeout, '--interval', cfg.waitInterval], { timeoutMs: GENERATE_KILL_MS })
}

/** Queue a failed job's landed Higgsfield job as an adoption (retryOf: Retry is refused for it). */
async function adoptLanded(job, landed) {
  if ((await readJsonl(P.queue)).some((q) => q.adoptHfJobId === landed.id)) return
  const { machine: _m, enqueuedAt: _e, enqueuedBy: _b, ...rest } = job
  const adoptId = newJobId()
  await appendJsonl(P.queue, {
    ...rest, jobId: adoptId, parentJobId: job.jobId, retryOf: job.jobId, adoptHfJobId: landed.id,
    enqueuedAt: new Date().toISOString(), enqueuedBy: 'worker:landed',
  })
  await log(`LANDED ${job.jobId}: the CLI reported an error, but Higgsfield made ${landed.id}; adopting it as ${adoptId}`)
}

/**
 * Failed jobs whose landed-check could not run (state.landedChecks): looked at again
 * once the CLI answers, and adopted if Higgsfield made them. Checked once a minute at
 * most; dropped after a day, by when Higgsfield's job list has long moved on.
 */
let landedCheckedAt = 0
async function recheckLanded(state) {
  const checks = Object.entries(state.landedChecks ?? {})
  if (DRY || checks.length === 0 || Date.now() - landedCheckedAt < 60_000) return
  landedCheckedAt = Date.now()
  if (!(await cliReady()).ok) return
  for (const [jobId, { model, prompt, since }] of checks) {
    let landed = null
    if (Date.now() - since < 24 * 3_600_000) {
      try { landed = await findLanded(model, prompt, since) } catch { return } // still cannot look
      const job = (await readJsonl(P.queue)).find((q) => q.jobId === jobId)
      if (landed && job) await adoptLanded(job, landed)
      else await log(`LANDED? ${jobId}: Higgsfield has no job for it; it stays failed`)
    }
    const { [jobId]: _done, ...left } = state.landedChecks
    state.landedChecks = left
  }
  await writeState(state)
}

// ---------------------------------------------------------------- generate

// Accumulated across a dry run so we can report one total before any spend.
const dryTotal = { jobs: 0, credits: 0, unpriced: 0 }

const COST_WINDOW_HOURS = Number(cfg.costWindowHours ?? 24)
// A held job is looked at again after this long, not every pass: each look
// plans and prices it, and the loop runs every few seconds.
const HOLD_RECHECK_MS = 60_000
const heldUntil = new Map()

/**
 * Record why a job is not generating, in state.held, so the panel can say so
 * instead of showing it as simply queued. Logged once per reason, not per pass.
 */
async function hold(state, jobId, reason, credits = null) {
  heldUntil.set(jobId, Date.now() + HOLD_RECHECK_MS)
  const prev = state.held?.[jobId]
  if (prev?.reason === reason) return
  state.held = { ...(state.held ?? {}), [jobId]: { reason, credits, since: prev?.since ?? new Date().toISOString() } }
  await log(`HOLD ${jobId}: ${reason}`)
  await writeState(state)
}

function unhold(state, jobId) {
  heldUntil.delete(jobId)
  if (!state.held?.[jobId]) return
  const { [jobId]: _, ...rest } = state.held
  state.held = rest
}

/**
 * Several generations at once, machine-wide: up to cfg.maxConcurrentGenerations
 * (the account's parallel limit; Higgsfield's Ultra plan runs 8), shared by every
 * project's worker on this machine, since they all spend from one account.
 *
 * Each running generation holds one slot file in GENERATE_SLOTS_DIR, and its note
 * says what it will cost. The spend ceiling counts those reservations as spent:
 * ledger rows are only written when a generation ends, so without them several
 * jobs started together could each see the same remaining room. GENERATE_LOCK is
 * now held only for the moment of checking the ceiling and taking a slot, so the
 * check and the reservation are one step across every project's worker.
 */
const MAX_PARALLEL = Math.max(1, Number(cfg.maxConcurrentGenerations ?? 8))
let holdingGenerateLock = false
let waitingForSlot = false
async function releaseGenerateLock() {
  if (!holdingGenerateLock) return
  holdingGenerateLock = false
  await releaseFileLock(GENERATE_LOCK)
}

/** This worker's generations in flight: jobId -> { promise, since }. */
const inFlight = new Map()
/** Slot files this worker holds, released on the way out whatever happens. */
const heldSlots = new Set()

const slotFile = (i) => path.join(GENERATE_SLOTS_DIR, `slot-${i}.lock`)

/** Credits reserved by every live slot on this machine: generations started and not yet in a ledger. */
async function reservedCredits() {
  let total = 0
  for (let i = 1; i <= MAX_PARALLEL; i++) {
    const lock = await readLock(slotFile(i))
    if (!lock || lockIsStale(lock)) continue
    const credits = Number(lock.text.split('\n')[0].trim().split(/\s+/)[3])
    if (Number.isFinite(credits)) total += credits
  }
  return total
}

/** Take a free slot for this job. Returns the slot file, or null when all are taken. */
async function takeSlot(jobId, credits) {
  for (let i = 1; i <= MAX_PARALLEL; i++) {
    const file = slotFile(i)
    if (await acquireFileLock(file, { note: `${PROJECT.slug} ${jobId} ${credits ?? 0}` })) {
      heldSlots.add(file)
      return file
    }
  }
  return null
}

async function releaseSlot(file) {
  heldSlots.delete(file)
  await releaseFileLock(file)
}

async function releaseAllSlots() {
  for (const file of [...heldSlots]) await releaseSlot(file)
}

/** What the panel shows as generating: every job in flight (lib/store.ts getGeneratingJobIds). */
async function writeNow() {
  const jobs = [...inFlight].map(([jobId, f]) => ({ jobId, since: f.since }))
  // `jobId` stays for a panel from before several ran at once.
  await fs.writeFile(P.workerNow, JSON.stringify({ jobId: jobs[0]?.jobId ?? null, jobs })).catch(() => {})
}

/** Wait for every generation in flight to finish. Never cut one off: it is paid for. */
async function settleInFlight() {
  if (inFlight.size === 0) return
  await log(`waiting for ${inFlight.size} generation(s) in flight to finish`)
  await Promise.allSettled([...inFlight.values()].map((f) => f.promise))
}

// The ledger is read and written whole; generations ending together must take turns.
let ledgerTurn = Promise.resolve()
function ledgerAppendQueued(entry) {
  const run = ledgerTurn.then(() => ledgerAppend(entry))
  ledgerTurn = run.catch(() => {})
  return run
}

/** Higgsfield refused because this account is already at its parallel limit: nothing was made. */
const AT_LIMIT_RX = /concurren|too many (?:requests|jobs|generations|tasks)|rate.?limit|\b429\b|parallel/i

/**
 * Has this job already been sent to Higgsfield, by any worker on this machine?
 * A live slot naming it (running now), or a ledger row of this machine's for it
 * (finished). A job id is sent once: a retry, a regenerate or an adoption is a new
 * job id. Asked under GENERATE_LOCK, so two workers cannot both answer no.
 */
async function alreadySent(jobId) {
  for (let i = 1; i <= MAX_PARALLEL; i++) {
    const lock = await readLock(slotFile(i))
    if (!lock || lockIsStale(lock)) continue
    if (lock.text.split('\n')[0].trim().split(/\s+/)[2] === jobId) return `slot ${i} (pid ${lock.pid}) is generating it`
  }
  const { rows } = await readCsv(P.ledger)
  const row = rows.find((r) => r.job_id === jobId && (!r.machine || r.machine === MACHINE))
  return row ? `the ledger already has it (${row.state}, Higgsfield ${row.hf_job_id || 'no id'})` : null
}

/** This machine has asked to cancel this job (job.cancel) and the request is not settled yet. */
async function cancelPending(jobId) {
  const done = new Set(state.processedRequests ?? [])
  const reqs = await readJsonl(P.jobRequests)
  return reqs.some((r) => r?.type === 'job.cancel' && r.jobId === jobId && !done.has(r.id) && (!r.machine || r.machine === MACHINE))
}

async function runQueue(state) {
  try { return await drainQueue(state) } finally { await releaseGenerateLock() }
}

/**
 * Start what can start. Returns without waiting for the generations it began:
 * each runs on (runGeneration) while the loop carries on applying decisions and
 * requests, and the next pass starts more as slots free up.
 */
async function drainQueue(state) {
  const all = await readJsonl(P.queue)
  const done = new Set(state.processedJobs)
  // A job queued by an older panel, before jobs said which machine queued them, and
  // never generated: no machine may take it, since two could. Recorded, not run.
  for (const job of all.filter((q) => !done.has(q.jobId) && ownerOf(q) === 'old')) {
    if (DRY) continue
    recordFailure(state, job.jobId, OLD_PANEL)
    state.processedJobs.push(job.jobId)
    done.add(job.jobId)
    await log(`SKIP ${job.jobId}: ${OLD_PANEL}`)
  }
  await recheckLanded(state)
  // Only this machine's jobs: another machine generates its own, on its own account.
  const queue = all.filter((q) => ownerOf(q) === 'mine')
  // Holds for jobs that are no longer pending (processed, or gone) are stale.
  for (const id of Object.keys(state.held ?? {})) if (done.has(id) || !queue.some((q) => q.jobId === id)) unhold(state, id)
  // Reference-studio tries go first: Hamed is waiting on them in an open dialog.
  // They pass the same price, lock and ceiling checks as everything else.
  // Held jobs waiting out their recheck are left out BEFORE the per-run cap, so a
  // run of held jobs (over the per-job ceiling, say) never starves the ones behind.
  const waiting = queue.filter((q) => !done.has(q.jobId) && !inFlight.has(q.jobId) && (DRY || (heldUntil.get(q.jobId) ?? 0) <= Date.now()))
  const pending = [...waiting.filter((q) => q.priority), ...waiting.filter((q) => !q.priority)].slice(0, cfg.maxJobsPerRun)
  if (pending.length === 0) return 0

  if (!DRY) {
    const ready = await cliReady()
    if (!ready.ok) {
      for (const job of pending) await hold(state, job.jobId, ready.reason)
      return 0
    }
  }

  let count = 0

  for (const job of pending) {
    await releaseGenerateLock()
    // A stop lets what is in flight finish (main loop), but starts nothing new.
    if (await stopRequested()) break
    if (!DRY && await lockLost()) break
    if (!DRY && (heldUntil.get(job.jobId) ?? 0) > Date.now()) continue
    if (!DRY && inFlight.size >= MAX_PARALLEL) break

    // Read the registries per job, under the registry lock: index requests are
    // applied while earlier jobs generate, so a copy from the start of the run
    // can be minutes out of date.
    const plan = await exclusive(async () => {
      const [entities, { rows: assets }] = await Promise.all([loadEntities(), readCsv(P.manifest)])
      return planJob(job, entities, assets, { cfg, dry: DRY })
    })
    if (plan.skip) {
      await log(`SKIP ${job.jobId}: ${plan.skip}`)
      state.processedJobs.push(job.jobId)
      continue
    }
    const { targetId, refPaths, model, params, entry } = plan
    // Sound as the model took it (generate_audio, or Kling's sound on|off); undefined for images.
    const sound = isVideoModel(model) ? soundOf(entry, params) : undefined

    const priced = await estimateCost(model, params)
    // An imported job (job.import) carries what the account was really charged; that, not today's price, is its ledger row.
    const credits = Number.isFinite(job.importedCost) ? job.importedCost : priced.credits
    const priceError = priced.error
    await log(`COST ${job.jobId} ${model} = ${credits ?? `unknown (${priceError})`}${credits != null ? ' credits' : ''}`)
    // A job Higgsfield already made and charged for (findLanded, job.adopt): only fetched,
    // so nothing is spent here and no ceiling applies. The price is for the ledger row.
    const adopting = job.adoptHfJobId ?? null

    // Never spend without a price: an unpriced job would pass both ceilings unchecked.
    if (credits == null && !DRY && !adopting) {
      await hold(state, job.jobId, `could not be priced, so it will not generate: ${priceError}`)
      continue
    }
    if (credits != null && credits > cfg.perJobCostCeilingCredits && !adopting) {
      await hold(state, job.jobId, `${credits} credits is more than perJobCostCeilingCredits ${cfg.perJobCostCeilingCredits}`, credits)
      continue
    }

    if (DRY) {
      dryTotal.jobs++
      if (credits != null) dryTotal.credits += credits
      else dryTotal.unpriced++
      await log(`DRY-RUN would generate ${job.jobId} -> ${targetId} ${job.variant} (${model}) refs=${refPaths.length}${sound !== undefined ? ` sound=${sound}` : ''}`)
      continue
    }

    // The ceiling check and the slot are one step, under the machine-wide lock:
    // two projects' workers must not both reserve the same remaining room.
    if (!(await acquireFileLock(GENERATE_LOCK, { note: PROJECT.slug }))) break // another worker is reserving; next pass
    holdingGenerateLock = true
    const recent = (await spentWithin(COST_WINDOW_HOURS)) + (await reservedCredits())
    if (credits != null && recent + credits > cfg.costCeilingCredits && !adopting) {
      await releaseGenerateLock()
      await hold(state, job.jobId, `${credits} credits would pass costCeilingCredits ${cfg.costCeilingCredits} for the last ${COST_WINDOW_HOURS} h (${recent} spent or running across all projects); it runs once older spend leaves the window`, credits)
      continue
    }
    // Never send one job twice, whatever another worker or an old state file says.
    // Cancelled (job.cancel) while this pass was pricing it: settled already, start nothing.
    if (state.processedJobs.includes(job.jobId)) { await releaseGenerateLock(); continue }
    // A cancel waiting in the request log wins too: a pass drains the queue before
    // it reads new requests, and the request is settled by the next one.
    if (await cancelPending(job.jobId)) {
      await releaseGenerateLock()
      await log(`HOLD ${job.jobId}: a cancel is waiting for it; not starting it`)
      continue
    }
    const sent = adopting ? null : await alreadySent(job.jobId)
    if (sent) {
      await releaseGenerateLock()
      await log(`SKIP ${job.jobId}: already sent to Higgsfield, ${sent}; not generating it again`)
      state.processedJobs.push(job.jobId)
      continue
    }
    const slot = await takeSlot(job.jobId, adopting ? 0 : credits)
    await releaseGenerateLock()
    if (!slot) {
      if (!waitingForSlot) await log(`WAIT all ${MAX_PARALLEL} generation slots on this machine are in use; ${job.jobId} starts when one frees`)
      waitingForSlot = true
      break
    }
    waitingForSlot = false
    unhold(state, job.jobId)

    const since = new Date().toISOString()
    const promise = runGeneration(state, job, plan, { credits, sound, adopting })
      .catch((e) => log(`ERROR generating ${job.jobId}: ${e.stack ?? e.message}`))
      .finally(async () => {
        inFlight.delete(job.jobId)
        await releaseSlot(slot)
        await writeNow()
      })
    inFlight.set(job.jobId, { promise, since })
    await writeNow()
    count++
  }
  return count
}

/**
 * One generation, start to finish: create (or fetch an adopted job), then file
 * the take, the sidecar and the ledger row. Runs alongside others; everything
 * it writes is per job, except the ledger and state, which take turns.
 */
async function runGeneration(state, job, plan, { credits, sound, adopting }) {
  const { shot, entity, targetId, prompt, model, params, sentRefs, hfDraft } = plan
  const args = [
    'generate', 'create', model,
    ...paramsToArgs(params),
    '--wait', '--wait-timeout', cfg.waitTimeout, '--wait-interval', cfg.waitInterval,
  ]
  await log(adopting
    ? `ADOPT ${job.jobId} ${targetId}: Higgsfield job ${adopting}, already made and charged; fetching it`
    : `GENERATE ${job.jobId} ${targetId} ${job.variant} model=${model}${sound !== undefined ? ` sound=${sound}` : ''} (${inFlight.size + 1} running)`)
  const startedAt = Date.now()
  const res = adopting ? await fetchLanded(adopting) : await hfJson(args, { timeoutMs: GENERATE_KILL_MS })

  // One ledger row per job that reached Higgsfield, whatever came of it: the
  // spend ceiling reads the ledger, and a charge missing from it is room that
  // is not really there (lib/spend.mjs says which states count).
  const ledgerRow = (ledgerState, hfJobId) => ledgerAppendQueued({
    job_id: job.jobId, content_hash: '', author: job.enqueuedBy, type: ledgerType(model),
    target: job.target ?? '', resolved_target: targetId, variant: job.variant ?? '', engine: 'higgsfield',
    state: ledgerState, ingested: job.originalAt ?? new Date().toISOString(), source_file: 'queue',
    parent_job_id: job.parentJobId ?? '', hf_job_id: hfJobId ?? '', attempt: String(job.attempt ?? 1),
    cost: String(credits ?? ''), machine: MACHINE,
  })

  if (res.code !== 0) {
    const said = `${res.stderr ?? ''} ${res.stdout ?? ''}`
    // At the account's parallel limit: Higgsfield made nothing. Not a failure: wait and try again.
    if (!adopting && !extractJobId(res.json) && AT_LIMIT_RX.test(said)) {
      await log(`LIMIT ${job.jobId}: Higgsfield is at this account's parallel limit; it goes again shortly`)
      await hold(state, job.jobId, 'Higgsfield is running as many generations as this account allows; it starts when one finishes')
      return
    }
    const timedOut = /\[worker\] timed out|timed out waiting|wait(?:ing)? timeout (?:reached|exceeded)|deadline exceeded/i.test(res.stderr)
    const reason = timedOut
      ? `Higgsfield did not finish within ${cfg.waitTimeout}; it may still complete and be charged`
      : cliProblem(res.stderr || res.stdout)
    await log(`FAIL ${job.jobId}: exit ${res.code} ${res.stderr.trim().slice(0, 400)}`)
    await ledgerRow(timedOut ? 'TIMED_OUT' : 'FAILED', extractJobId(res.json))
    recordFailure(state, job.jobId, reason)
    state.processedJobs.push(job.jobId)
    // Did it land anyway? Then it is adopted as the next job instead of being lost
    // (and Retry is refused for it: retryOf). Never for an adoption that failed.
    if (!adopting && !extractJobId(res.json)) {
      try {
        const landed = await findLanded(model, prompt, startedAt)
        if (landed) await adoptLanded(job, landed)
      } catch (e) {
        // Could not look (signed out, say): look again once the CLI works (recheckLanded).
        state.landedChecks = { ...(state.landedChecks ?? {}), [job.jobId]: { model, prompt, since: startedAt } }
        await log(`LANDED? ${job.jobId}: could not check whether Higgsfield made it anyway (${e.message}); checking again once the CLI answers`)
      }
    }
    await writeState(state)
    return
  }

  const hfJobId = extractJobId(res.json) ?? `local_${Date.now().toString(36)}`
  const urls = extractResultUrls(res.json)
  if (urls.length === 0) {
    // Do not guess. Keep the raw response so the schema can be pinned down.
    const dir = path.join(P.staging, hfJobId)
    await fs.mkdir(dir, { recursive: true })
    await fs.writeFile(path.join(dir, 'raw-response.json'),
      JSON.stringify(res.json ?? res.stdout, null, 2))
    const status = [res.json].flat().map((j) => j?.status).filter(Boolean).join(', ')
    await log(`WARN ${job.jobId}: no result URLs found${status ? ` (status ${status})` : ''}. Raw response saved to ${dir}/raw-response.json`)
    await ledgerRow('NO_RESULT', hfJobId)
    recordFailure(state, job.jobId, `Higgsfield returned no file${status ? ` (status: ${status})` : ''}`)
    state.processedJobs.push(job.jobId)
    await writeState(state)
    return
  }

  const dir = path.join(P.staging, hfJobId)
  await fs.mkdir(dir, { recursive: true })
  const candidates = []
  for (let i = 0; i < urls.length; i++) {
    const take = 'T' + String(i + 1).padStart(2, '0')
    const file = `${take}${extFromUrl(urls[i])}`
    try {
      const bytes = await download(urls[i], path.join(dir, file))
      candidates.push({ file, take, resultUrl: urls[i] })
      await log(`DOWNLOADED ${hfJobId}/${file} (${bytes} bytes)`)
    } catch (e) {
      await log(`WARN download failed for ${urls[i]}: ${e.message}`)
    }
  }

  // The sidecar keeps the normalised params (a real boolean for sound), so a
  // revision or final inherits what was actually sent.
  const sentParams = { ...(job.params ?? {}) }
  // Kept as generate_audio whatever the model calls it: that is the job's intent, which planJob maps.
  if (sound !== undefined) sentParams.generate_audio = sound
  else delete sentParams.generate_audio

  await fs.writeFile(path.join(dir, 'job.json'), JSON.stringify({
    jobId: job.jobId,
    parentJobId: job.parentJobId ?? null,
    hfJobId,
    attempt: job.attempt ?? 1,
    stage: job.stage ?? null,
    label: job.label ?? null,
    target: targetId,
    isShot: Boolean(shot),
    outputFolder: shot ? await shotFolder(shot) : entity?.folder ?? null,
    variant: job.variant || entity?.canonical_variant || 'V01',
    // A reference-studio try: decided in the studio, not on the Review page.
    ...(job.studio && { studio: job.studio }),
    model,
    prompt,
    // The un-augmented prompt and the notes so far. Revisions rebuild from
    // these; without them attempt 3 stacks a second revision block on the first.
    basePrompt: job.basePrompt ?? job.prompt,
    revisionNotes: job.revisionNotes ?? [],
    params: sentParams,
    refs: job.refs ?? [],
    // Every image the model was given, the job's own and those a rule or note pulled in. With `prompt`
    // (the text exactly as sent) this is what a final of this take reuses.
    sentRefs,
    // Made as a Higgsfield draft: approving it untouched finishes this very draft at full quality.
    ...(hfDraft && { hfDraft: true }),
    // A final that is a draft finished, not generated again.
    ...(job.draftJobId && { convertedFrom: job.draftJobId }),
    // Which 1080p of its draft this is, and (sent from Review) which attempt of the plan it came from.
    ...(job.finalVersion && { finalVersion: job.finalVersion }),
    ...(job.fromAttempt && { fromAttempt: job.fromAttempt }),
    createdAt: new Date().toISOString(),
    costCredits: credits ?? null,
    candidates,
    rawResponse: res.json ?? null,
  }, null, 2))

  await ledgerRow('GENERATED', hfJobId)

  if (credits != null) state.spentCredits += credits
  state.processedJobs.push(job.jobId)
  // Persist after EVERY job. A kill between jobs would otherwise lose the
  // record of work already paid for, and the next run would buy it again.
  await writeState(state)
}

// ---------------------------------------------------------------- verdicts

async function runDecisions(state) {
  const decisions = await readJsonl(P.reviewLog)
  const seen = new Set(state.processedDecisions)
  const unseen = decisions.filter((d) => !seen.has(d.id))
  if (unseen.length === 0) return 0
  // A decision belongs to the machine it was made on: the reviewer is at that
  // machine, and its worker is the one running. (It used to belong to the machine
  // that generated the take, which left a decision made here on a take from a
  // machine that was switched off applied by nobody: gone from Review, never
  // regenerated.) A decision from before panels tagged their machine belongs to
  // the machine that generated the take. The same take decided on two machines
  // before they synced is applied once: see decidedTakes below.
  const jobMachine = new Map((await readJsonl(P.queue)).map((q) => [q.jobId, q.machine]))
  const ownerOfDecision = (d) => ownerOf(d.machine ? d : jobMachine.get(d.jobId) ? { machine: jobMachine.get(d.jobId) } : d)
  // A decision from an older panel that nobody applied: never guessed at (two
  // machines could both apply it). It fails the usual way, so the take goes back
  // to Review with the reason, to be decided again.
  for (const d of unseen.filter((x) => ownerOfDecision(x) === 'old')) {
    if (DRY) continue
    state.failedDecisions = { ...(state.failedDecisions ?? {}), [d.id]: OLD_PANEL }
    state.processedDecisions.push(d.id)
    await log(`SKIP decision ${d.id}: ${OLD_PANEL}`)
  }
  // Only this machine's decisions: another machine applies its own.
  const fresh = unseen.filter((d) => ownerOfDecision(d) === 'mine')
  if (fresh.length === 0) return 0
  // A take already decided (on another machine too, before the two synced): the
  // first decision stands, a second one is recorded and left at that. Every
  // machine's applied decisions count, read from their state files.
  const failed = state.failedDecisions ?? {}
  const appliedAnywhere = (await processedAnywhere(state)).decisions
  // In log order: a reopen (a discarded take put back on Review) makes its take undecided again.
  const decidedTakes = new Set()
  const lastApplied = new Map()
  for (const d of decisions.filter((x) => appliedAnywhere.has(x.id) && !failed[x.id])) {
    if (d.verdict === 'reopened') { decidedTakes.delete(d.candidate); lastApplied.delete(d.candidate) } else { decidedTakes.add(d.candidate); lastApplied.set(d.candidate, d.verdict) }
  }

  const entities = await loadEntities()
  let count = 0

  for (const d of fresh) {
    // Put a discarded take back on Review. Only after a discard: an accepted take
    // is filed and a denied one regenerated, and those are not undone here.
    if (d.verdict === 'reopened') {
      if (DRY) { await log(`DRY-RUN would reopen ${d.candidate}`); continue }
      try {
        if (lastApplied.get(d.candidate) !== 'discarded') {
          throw new FilingError(`${d.candidate} was ${lastApplied.get(d.candidate) ?? 'never decided'}, not discarded; only a discarded take is put back`)
        }
        await reopen(d)
        decidedTakes.delete(d.candidate)
        lastApplied.delete(d.candidate)
      } catch (e) {
        if (!(e instanceof FilingError)) throw e
        state.failedDecisions = { ...(state.failedDecisions ?? {}), [d.id]: e.message }
        await log(`REOPEN ${d.id} refused: ${e.message}`)
      }
      state.processedDecisions.push(d.id)
      count++
      continue
    }
    if (decidedTakes.has(d.candidate)) {
      if (!DRY) {
        await log(`SKIP decision ${d.id}: ${d.candidate} was already decided; the first decision stands`)
        state.processedDecisions.push(d.id)
        count++
      }
      continue
    }
    try {
      const batchDir = path.join(ROOT, path.dirname(d.candidate))
      let sidecar = null
      try {
        sidecar = JSON.parse(await fs.readFile(path.join(batchDir, 'job.json'), 'utf8'))
      } catch { /* candidate may predate sidecars */ }

      const uploads = Array.isArray(d.uploads) ? d.uploads : []

      if (DRY) {
        if (uploads.length) {
          try {
            for (const line of await checkUploads(uploads)) await log(`DRY-RUN would file ${line}`)
          } catch (e) {
            if (!(e instanceof FilingError)) throw e
            await log(`DRY-RUN filing would FAIL for ${d.id}: ${e.message}`)
          }
        }
        if (Array.isArray(d.refs)) await log(`DRY-RUN refs for ${d.id}: ${d.refs.join(', ') || '(none)'}`)
        await log(`DRY-RUN would ${d.verdict} ${d.candidate}`)
        continue
      }

      // A discard only moves the take out of the way: no uploads filed, nothing queued.
      if (d.verdict === 'discarded') {
        await discard(d)
        state.processedDecisions.push(d.id)
        decidedTakes.add(d.candidate)
        lastApplied.set(d.candidate, 'discarded')
        count++
        continue
      }

      // Uploads are filed, and the new reference list proven resolvable, BEFORE
      // the candidate is moved or anything is queued. A decision either applies
      // whole or not at all -- never a half-applied change that then spends.
      let refs = sidecar?.refs ?? []
      let uploadTokens = {}
      try {
        const tokens = await fileDecisionUploads(d, uploads)
        uploadTokens = tokens
        if (Array.isArray(d.refs)) {
          refs = await resolveDecisionRefs(d.refs, tokens)
          await log(`REFS ${d.id}: [${(sidecar?.refs ?? []).join(', ')}] -> [${refs.join(', ')}]`)
        }
      } catch (e) {
        if (!(e instanceof FilingError)) throw e
        await appendJsonl(P.filings, { decisionId: d.id, ok: false, reason: e.message, ts: new Date().toISOString() })
        await log(`FAILED decision ${d.id}: ${e.message}. Candidate returned to review.`)
        state.failedDecisions = { ...(state.failedDecisions ?? {}), [d.id]: e.message }
        state.processedDecisions.push(d.id)
        count++
        continue
      }

      if (d.verdict === 'accepted') {
        // Approving a cheap draft does not promote it — it buys the expensive
        // final. Only a final render becomes the entity's asset.
        if (sidecar?.stage === 'draft') {
          await archiveDraft(d)
          if (shouldQueueFinal(d)) await enqueueFinal(d, sidecar, refs)
          else await log(`DRAFT ${sidecar.jobId} approved with no 1080p (another attempt is the one going to 1080p)`)
        } else {
          await promote(d, sidecar)
        }
      } else if (d.verdict === 'denied') {
        await reject(d)
        if (d.requeue) await enqueueRevision(d, sidecar, entities, refs, uploadTokens)
      } else {
        // Left unprocessed and logged, like any other error: a newer panel's verdict waits for a newer worker.
        throw new Error(`unknown verdict "${d.verdict}"`)
      }
      state.processedDecisions.push(d.id)
      decidedTakes.add(d.candidate)
      count++
    } catch (e) {
      await log(`ERROR handling decision ${d.id}: ${e.message}`)
      // Leave it unprocessed so it is retried next pass rather than silently lost.
    }
  }
  return count
}

/**
 * File every upload on a decision. Already-filed uploads (a retry after a crash)
 * reuse their recorded token instead of being filed twice.
 * Returns { uploadId: '@KIND-NNN/Vnn' }.
 */
async function fileDecisionUploads(decision, uploads) {
  const tokens = {}
  if (uploads.length === 0) return tokens

  for (const f of await readJsonl(P.filings)) {
    if (f.decisionId === decision.id && f.ok && f.uploadId) tokens[f.uploadId] = f.token
  }
  await checkUploads(uploads, new Set(Object.keys(tokens)))

  for (const u of uploads) {
    if (tokens[u.id]) continue
    const filed = await fileUpload(u, decision)
    tokens[u.id] = filed.token
    await appendJsonl(P.filings, {
      decisionId: decision.id, uploadId: u.id, ok: true, token: filed.token,
      entity: filed.entity, filename: filed.filename, ts: new Date().toISOString(),
    })
  }
  // Every file has moved into the index; drop the emptied working folder.
  await fs.rmdir(path.join(P.uploads, decision.id)).catch(() => {})
  return tokens
}

/** Swap upload placeholders for real tokens and prove every token resolves to a file. */
async function resolveDecisionRefs(list, tokens) {
  const [entities, { rows: assets }] = await Promise.all([loadEntities(), readCsv(P.manifest)])
  const out = []
  for (const raw of list) {
    const token = String(raw).startsWith('upload:') ? tokens[String(raw).slice(7)] : String(raw)
    if (!token) throw new FilingError(`reference ${raw} points at an upload that was not filed`)
    const r = await resolveRef(token, entities, assets)
    if (!r.ok) throw new FilingError(`reference ${token}: ${r.reason}`)
    if (!out.includes(token)) out.push(token)
  }
  return out
}

/** Keep the approved draft as a record; it is not the deliverable. */
async function archiveDraft(decision) {
  const src = path.join(ROOT, decision.candidate)
  const dir = path.join(P.drafts, decision.hfJobId)
  await fs.mkdir(dir, { recursive: true })
  const dest = path.join(dir, path.basename(src))
  try {
    await fs.copyFile(src, dest)
    await fs.rm(src, { force: true })
  } catch (e) { if (e.code !== 'ENOENT') throw e }
  await log(`DRAFT APPROVED ${decision.candidate} -> ${rel(dest)}`)
}

/**
 * The parameters a decision's follow-up job carries: the sidecar's, with the
 * reviewer's Sound choice on top when the model makes video. Absent a choice,
 * the sidecar value stands and planJob fills a missing one with the default (on).
 */
function paramsFor(decision, sidecar) {
  const params = { ...(sidecar.params ?? {}) }
  if (isVideoModel(sidecar.model) && typeof decision.sound === 'boolean') params.generate_audio = decision.sound
  return params
}

/**
 * Re-run an approved draft at final resolution. Same prompt, same references,
 * same variant — the only thing that changes is quality, so the shot Hamed
 * approved is the shot he gets.
 */
async function enqueueFinal(decision, sidecar, refs) {
  const jobId = newJobId()
  const finalRes = stageResolution(sidecar.model, 'final', cfg)
  const params = paramsFor(decision, sidecar)

  // The approved draft is what was approved, so its final sends the very same text and images:
  // not the prompt rebuilt from today's notes and rules, and never an earlier version of it.
  // Only when the reviewer changed the references on accepting is the text rebuilt, since its
  // image numbers would no longer match. A take from before this was recorded rebuilds as before.
  // Finish the draft itself instead of generating again unless the references, an upload or the sound
  // changed, or the reviewer unticked "Finish this exact draft" (finishesDraft). A note typed on
  // accepting is a remark kept in the review log: it neither blocks the finish nor reaches the final.
  const entry = modelEntry(loadCatalog(), sidecar.model)
  // Accepting a draft that already has a 1080p (sent from Review) makes another one: a new generation, version n+1.
  const made = (await readJsonl(P.queue)).filter((q) => q.parentJobId === sidecar.jobId && q.stage === 'final').length
  const { record, convert, reuse } = buildFinalJob({
    jobId, decision, sidecar, refs, entry, cfg, params, finalRes,
    target: await currentShotId(sidecar.target), enqueuedBy: 'worker:final',
    version: made + 1, noConvert: made > 0,
  })
  await appendJsonl(P.queue, record)
  await log(`FINAL QUEUED ${sidecar.jobId} -> ${jobId} at ${finalRes ?? 'its own resolution'}${convert ? ' by finishing the approved draft itself (no new generation)' : reuse ? " as a new generation with the approved draft's exact prompt" : ''}${'generate_audio' in params ? ` sound=${params.generate_audio}` : ''}`)
}

async function enqueueRevision(decision, sidecar, entities, refs, uploadTokens = {}) {
  if (!sidecar) { await log(`SKIP revision for ${decision.id}: no sidecar`); return }

  const attempt = (sidecar.attempt ?? 1) + 1
  if (attempt > cfg.maxAttempts) {
    await log(`STOP ${sidecar.jobId}: attempt ${attempt} exceeds maxAttempts ${cfg.maxAttempts}. Needs a human rethink.`)
    return
  }

  // Carry every prior note forward so attempt 3 does not reintroduce the fault
  // that attempt 2 was told to fix.
  const priorNotes = (sidecar.revisionNotes ?? [])
  // The reviewer may write in Farsi; an English version, when given, is what the model reads.
  // An "@upload:u1" mention becomes the token that upload was filed as.
  const filed = (text) => String(text ?? '').replace(/@upload:(u\d{1,3})(?![\w/-])/g, (m, id) => uploadTokens[id] ?? m)
  const note = filed(decision.notesEn || decision.notes || '')
  // "Replace prompt" on Review: the reviewer's prompt is the whole prompt. The notes
  // so far were written against the old one, so none of them is carried over.
  const typedPrompt = typeof decision.prompt === 'string' && decision.prompt.trim() ? filed(decision.prompt.trim()) : null
  // A whole prompt pasted into the note box (it opens on "Add a note") is not a note: kept as one,
  // the OLD prompt still leads and the new text is only a line of "fixes" under it -- and the final,
  // built from the approved draft, repeats that. A note this long that opens like a prompt heading
  // ("PLAN 08 | ...") is the new prompt.
  const noteIsPrompt = !typedPrompt && looksLikeWholePrompt(note)
  const replaced = typedPrompt ?? (noteIsPrompt ? note.trim() : null)
  const revisionNotes = replaced ? [] : [...priorNotes, note].filter(Boolean)
  const basePrompt = replaced ?? sidecar.basePrompt ?? sidecar.prompt

  const stamp = new Date().toISOString().slice(0, 10).replace(/-/g, '')
  const jobId = `J-${stamp}-${Math.random().toString(36).slice(2, 5).toUpperCase()}`
  // A rejected draft re-rolls as a draft: never escalate cost on a failure. A rejected FINAL goes the way
  // the reviewer chose: Modify runs the same 1080p again with the changes, Deny falls back to a cheap
  // draft, as for any rejected take. A decision that does not say (an older panel) keeps the stage it was.
  let stage = sidecar.stage ?? null
  if (sidecar.stage === 'final' && decision.regenStage === 'draft' && hasDraftStage(sidecar.model)) stage = 'draft'
  const params = paramsFor(decision, sidecar)
  const resolution = stage ? stageResolution(sidecar.model, stage, cfg) : null
  if (resolution) params.resolution = resolution

  await appendJsonl(P.queue, {
    jobId,
    parentJobId: sidecar.jobId,
    attempt,
    stage,
    target: await currentShotId(sidecar.target),
    variant: sidecar.variant,
    model: sidecar.model,
    prompt: basePrompt,
    basePrompt,
    params,
    refs: refs ?? sidecar.refs ?? [],
    revisionNotes,
    label: sidecar.label ?? null,
    enqueuedAt: new Date().toISOString(),
    enqueuedBy: 'worker:revision',
  })
  await log(`REQUEUED ${sidecar.jobId} -> ${jobId} (attempt ${attempt})${'generate_audio' in params ? ` sound=${params.generate_audio}` : ''}${stage !== (sidecar.stage ?? null) ? ` as a ${stage} (was a ${sidecar.stage})` : sidecar.stage === 'final' ? ' as a final again (modify)' : ''}${replaced ? (noteIsPrompt ? ' with a new prompt (written in the note box)' : ' with a new prompt') : ''} reason: ${note || '(none)'}`)
}

// ---------------------------------------------------------------- main

/**
 * The worker's state, shared by the passes and the watchers. Read once at
 * start: only the worker writes state.json, and the in-use checks must see a
 * job that is generating right now as still pending.
 */
let state

// In-process registry lock. A generation waits minutes on the CLI, and the
// References page should not wait with it, so index requests are applied
// during generations. Anything that reads the registries and then writes them
// (or relies on files staying put) holds this; the generation itself does not.
let lockTail = Promise.resolve()
async function exclusive(fn) {
  let release
  const mine = new Promise((r) => { release = r })
  const before = lockTail
  lockTail = lockTail.then(() => mine)
  await before
  try { return await fn() } finally { release() }
}

/** Apply requests from the References page. Returns how many were handled. */
async function applyIndexOps() {
  const n = await exclusive(() => runIndexOps(state, { dry: DRY }))
  if (n) await writeState(state)
  return n
}

/**
 * Prompts-page batches and Regenerate requests. Validation and approval are
 * quick and run under the lock; pricing spawns the CLI per job and runs
 * without it, so a long batch never stalls decisions or index requests.
 */
async function applyJobRequests() {
  const n = await exclusive(() => runJobRequests(state, { dry: DRY }))
  if (n) await writeState(state)
  await priceBatches(state, { dry: DRY, exclusive })
  await priceStudioTries(state, { exclusive })
  return n
}

/**
 * Between passes the loop sleeps only pollSeconds, but a pass that generates
 * can take many minutes. Check for panel requests every few seconds regardless.
 * Files used by a queued or generating job are safe: index-ops refuses to move them.
 */
const WATCH_EVERY_MS = 3000
function watch(name, fn) {
  const tick = async () => {
    try {
      if (!DRY && await lockLost()) return
      await fn()
    } catch (e) {
      // A log that cannot be written (worker.log locked) must not end the watcher.
      try { await log(`${name} ERROR: ${e.stack ?? e.message}`) } catch { /* nothing more to do */ }
    } finally {
      setTimeout(tick, WATCH_EVERY_MS)
    }
  }
  setTimeout(tick, WATCH_EVERY_MS)
}

async function pass() {
  if (!DRY && await lockLost()) return 0
  const generated = await runQueue(state)
  const decided = await exclusive(() => runDecisions(state))
  await writeState(state)
  const managed = await applyIndexOps()
  const requested = await applyJobRequests()

  // One total, so the spend can be reported and approved before anything runs.
  if (DRY && dryTotal.jobs > 0) {
    await log(
      `DRY-RUN TOTAL: ${dryTotal.jobs} job(s), ${dryTotal.credits} credits`
      + (dryTotal.unpriced ? ` (+${dryTotal.unpriced} could not be priced)` : '')
      + ` | ceilings: ${cfg.perJobCostCeilingCredits}/job, ${cfg.costCeilingCredits} per ${COST_WINDOW_HOURS} h`,
    )
  }
  return generated + decided + managed + requested
}

async function main() {
  // A sandbox points SHM_HIGGSFIELD_JS at the stub CLI. If that path is wrong,
  // quietly finding the real CLI instead would spend real credits on test data.
  const stub = process.env.SHM_HIGGSFIELD_JS
  if (stub && !(await fs.access(stub).then(() => true, () => false))) {
    console.error(`SHM_HIGGSFIELD_JS is set to ${stub}, which does not exist. Refusing to start rather than fall back to the real Higgsfield CLI.`)
    process.exit(1)
  }
  const replay = await stateStartProblem()
  if (replay) {
    console.error(`Refusing to start ${PROJECT.slug}: ${replay}`)
    process.exit(1)
  }
  if (!(await acquireLock())) {
    console.error(`A worker is already running (lock: ${P.lock}). Delete it if that is stale.`)
    process.exit(1)
  }
  const cleanup = async () => { await releaseGenerateLock(); await releaseAllSlots(); await releaseLock(); process.exit(0) }
  process.on('SIGINT', cleanup)
  process.on('SIGTERM', cleanup)

  try {
    // A stop flag left by a crash must not stop this worker before it starts.
    await fs.rm(P.stopFlag, { force: true })
    // Nothing is in flight in a worker that has only just started.
    await fs.rm(P.workerNow, { force: true })
    await log(`worker started (project=${PROJECT.slug} code=${PROJECT.code} machine=${MACHINE} once=${ONCE} dryRun=${DRY} root=${ROOT})`)
    state = await readState()
    // The model list, once a day. A failure keeps the old list; it never stops the worker.
    const cat = await ensureFreshCatalog({ log })
    if (!cat.ok) await log(`MODELS not refreshed: ${cat.error}`)

    if (ONCE) { await pass(); await settleInFlight(); return }
    if (!DRY) {
      watch('INDEX OPS', applyIndexOps)
      watch('JOB REQUESTS', applyJobRequests)
    }
    for (;;) {
      if (await projectGone()) await exitGone()
      try { await pass() } catch (e) { await log(`PASS ERROR: ${e.stack ?? e.message}`).catch(() => {}) }
      if (await stopRequested()) await stopNow('idle')
      await new Promise((r) => setTimeout(r, cfg.pollSeconds * 1000))
    }
  } finally {
    await releaseLock()
  }
}

main().catch(async (e) => {
  await log(`FATAL: ${e.stack ?? e.message}`)
  await releaseGenerateLock()
  await releaseAllSlots()
  await releaseLock()
  process.exit(1)
})
