import fs from 'node:fs/promises'
import path from 'node:path'
import {
  CODE, P, appendJsonl, currentShotId, failedAnywhere, isShotId, loadEntities, log, readCsv, readJsonl, readText, resolveRef, restoreText,
  readLedger, spentWithin, usedShotIds, writeCsv,
} from './project.mjs'
import { parseCsv } from './csv.mjs'
import { checkBatch, hasDraftStage, isVideoModel, makeJob, newJobId, stageResolution } from './batch.mjs'
import { refreshCatalog } from './models.mjs'
import { priceStudio, sameProblem, studioHandlers } from './studio.mjs'
import { dropUpscaleSource, priceUpscales, upscaleHandlers } from './upscale.mjs'
import { videoUploadHandlers } from './video-upload.mjs'
import { FilingError, checkUploads, fileUpload, reserveEntity } from './promote.mjs'
import { NEXT_SCENE_RX, assignScenes } from './scenes.mjs'
import { stripCode } from './ids.mjs'
import { planJob } from './plan.mjs'
import { buildFinalJob } from './final-job.mjs'
import { modelEntry, modelProblem } from './model-schema.mjs'
import { loadCatalog } from './models.mjs'
import { hfJson } from './hf.mjs'
import { providerOf } from './provider-setting.mjs'
import { getProvider, providerForJob } from './providers/index.mjs'
import { amountOf, formatAmount, roundUsd, sameAmount, unitOf } from './money.mjs'
import { OLD_PANEL, ownerOf, requestOwners } from './machine.mjs'
import { PULL_FIRST, remoteChangedIndex } from './git-guard.mjs'

/**
 * True when any machine's worker has generated the job.
 *
 * A take is often reviewed on a different machine from the one that made it, and
 * the regenerate then comes from the reviewer's machine -- whose own state never
 * heard of the job. Each machine writes its own state file and they all travel
 * through git, so the job counts as generated if any of them lists it. Without
 * this, a take generated on one machine could not be regenerated from the other.
 */
export async function generatedAnywhere(jobId, state) {
  if ((state.processedJobs ?? []).includes(jobId)) return true
  const dir = path.dirname(P.state)
  let names = []
  try { names = await fs.readdir(dir) } catch { return false }
  for (const name of names) {
    if (!/^state\.[a-z0-9-]+\.json$/.test(name)) continue
    try {
      const other = JSON.parse((await fs.readFile(path.join(dir, name), 'utf8')).replace(/^﻿/, ''))
      if ((other.processedJobs ?? []).includes(jobId)) return true
    } catch { /* another machine's file may be mid-write or unreadable: it just does not count */ }
  }
  return false
}

/**
 * Requests from the panel's Prompts page and its Regenerate button.
 *
 * The panel appends to JOB_REQUESTS.jsonl; this is the only code that acts on
 * one. Outcomes are appended as events to JOB_REQUEST_RESULTS.jsonl and the
 * cursor is state.processedRequests. A batch moves through
 *   received -> validated -> pricing -> priced -> queued | discarded | rejected
 * and nothing spends until Hamed approves it: pricing calls `generate cost`,
 * which is free, and only an approve appends to QUEUE.jsonl.
 *
 * Each request is stamped with the provider it was made for ('cli', credits; or
 * 'api', dollars). Pricing, approval and the queued jobs follow that stamp; the
 * panel's switch is never read here.
 *
 * Entity numbers for NEW/KIND/SLUG proposals, and scene numbers for NEXT/EPnnn
 * rows, are reserved at approval, never
 * at validation, so a batch discarded after a typo burns no number. Numbers
 * are never reused (INDEXING.md), which is why that order matters.
 */

/**
 * The revision notes a regenerated job carries. Notes are written against the prompt they were
 * given for; once the prompt itself has been replaced they no longer describe it, and carried on
 * they would sit under text they were never about (the Review page drops them the same way).
 */
export function regenerateNotes(src, basePrompt, note) {
  const replaced = String(basePrompt) !== String(src.basePrompt ?? src.prompt ?? '')
  return replaced ? [note].filter(Boolean) : [...(src.revisionNotes ?? []), note].filter(Boolean)
}

/** A request that breaks a rule. Retrying cannot help, so it is recorded as refused. */
export class RequestError extends Error {}
const fail = (msg) => { throw new RequestError(msg) }

const emit = (event) => appendJsonl(P.jobRequestResults, { ...event, ts: new Date().toISOString() })

let cfg = null
export function configure(c) { cfg = c }
/** Whether this worker is generating a job right now (worker.mjs inFlight); set by the worker. */
let isRunning = () => false
export function configureRunning(fn) { isRunning = fn }

// ---------------------------------------------------------------- folding

/** A batch that has ended. Late events (a price that lands after a discard) must not reopen it. */
export const BATCH_FINAL = new Set(['queued', 'discarded', 'rejected'])

/**
 * A batch's state from its events. Mirrored by getBatches() in lib/store.ts,
 * so the page and the worker read the same status from the same lines.
 *
 * `message` is the latest problem, and is cleared once the batch gets past it
 * (priced or queued), so an old "not signed in" does not stay on a batch that
 * has since been priced. `priceErrors` says why a row could not be priced.
 */
export function foldBatch(events, batchId) {
  const st = { status: 'received', validated: null, priced: null, prices: {}, priceErrors: {}, queued: null, message: null }
  for (const e of events) {
    if (e.batchId !== batchId) continue
    const ended = BATCH_FINAL.has(st.status)
    switch (e.event) {
      case 'validated': if (!ended) { st.validated = e; st.status = 'validated' } break
      case 'price': {
        // Credits, or dollars for an API batch: a batch has one provider, so one unit.
        const value = e.provider === 'api' ? e.usd ?? null : e.credits
        st.prices[e.key] = value
        if (value == null && e.reason) st.priceErrors[e.key] = e.reason
        else delete st.priceErrors[e.key]
        if (st.status === 'validated') st.status = 'pricing'
        break
      }
      case 'priced': if (!ended) { st.priced = e; st.status = 'priced'; st.message = null } break
      case 'queued': st.queued = e; st.status = 'queued'; st.message = null; break
      case 'discarded': if (st.status !== 'queued') st.status = 'discarded'; break
      case 'rejected':
        if (e.scope === 'batch') { st.status = 'rejected'; st.message = e.reason } else if (!ended) st.message = e.reason
        break
      case 'error': if (!ended) st.message = e.reason; break
      default: break
    }
  }
  return st
}

// ---------------------------------------------------------------- providers

/** The provider a record is stamped with. A value nobody knows is refused, never taken as either. */
function providerFor(record) {
  return providerOf(record) ?? fail(`unknown provider '${record.provider}'`)
}

/**
 * Refuse a job sent to a provider that does not offer its model, rather than swap
 * it. Only the API is checked here: a CLI job is checked when it is planned, as ever.
 */
function requireModel(provider, model) {
  if (provider !== 'api') return
  const why = modelProblem(loadCatalog(provider), model)
  if (why) fail(why)
}

/** The CLI-only requests: the API has no way to fetch or list what was made on the website. */
function cliOnly(record, what) {
  if (providerFor(record) !== 'cli') fail(`${what} works only with the CLI: this one belongs to the Higgsfield API`)
}

/** Why the figure the approver saw does not match the batch's price, or null. */
function approvalProblem(req, provider, priced) {
  const api = provider === 'api'
  if ((api ? req.expectedTotal : req.expectedTotalUsd) != null) {
    return `this batch is priced in ${api ? 'dollars (Higgsfield API)' : 'credits (CLI)'}; reload the page and approve again`
  }
  const expected = api ? req.expectedTotalUsd : req.expectedTotal
  if (expected == null || !priced) return null
  const now = amountOf(priced)
  if (sameAmount(now, { unit: unitOf(provider), value: Number(expected) })) return null
  return `the price changed to ${api ? formatAmount(now) : `${priced.total} credits`} since the page was loaded; approve again`
}

/** What an approved batch is told when it cannot all run now, or undefined. */
async function ceilingNoteFor(provider, total) {
  const hours = Number(cfg.costWindowHours ?? 24)
  if (provider !== 'api') {
    const room = cfg.costCeilingCredits - (await spentWithin(hours))
    return total != null && total > room
      ? `${total} credits is more than the ${room} left under costCeilingCredits for the last ${hours} h; the worker holds the rest and starts them as older spend leaves the window`
      : undefined
  }
  const set = (v) => Number.isFinite(v) && v > 0
  if (!set(cfg.api?.perJobCostCeilingUsd) || !set(cfg.api?.costCeilingUsd)) {
    return 'These jobs will wait: set the API spend limits (api.perJobCostCeilingUsd and api.costCeilingUsd in worker/config.json) before anything generates through the API'
  }
  const room = Math.max(0, roundUsd(cfg.api.costCeilingUsd - (await spentWithin(hours, 'api'))))
  const usd = (value) => formatAmount({ unit: 'usd', value })
  return total != null && total > room
    ? `${usd(total)} is more than the ${usd(room)} left under api.costCeilingUsd for the last ${hours} h; the worker holds the rest and starts them as older spend leaves the window`
    : undefined
}

// ---------------------------------------------------------------- handlers

async function registries() {
  const [entities, { rows: assets }] = await Promise.all([loadEntities(), readCsv(P.manifest)])
  return { entities, assets }
}

/**
 * A batch's rows with every `upload:<id>` swapped for something the worker can
 * resolve. The Prompts page sends files with a batch; they are filed into the
 * index only when the batch is approved (FILINGS.jsonl, keyed by the submit's
 * request id), so a batch that is refused or discarded burns no entity number.
 * Until then a row points at the raw file (`pending:<request id>/u1`, resolved
 * by resolveRef), which is enough to validate and price it.
 */
export async function jobsOf(submit) {
  const jobs = Array.isArray(submit.jobs) ? submit.jobs : []
  if (!Array.isArray(submit.uploads) || submit.uploads.length === 0) return jobs
  const tokens = {}
  for (const f of await readJsonl(P.filings)) {
    if (f.requestId === submit.id && f.ok && f.uploadId) tokens[f.uploadId] = f.token
  }
  return jobs.map((j) => ({
    ...j,
    // "@upload:u3" typed in the prompt names that picture once it is filed; until then it stays as typed.
    ...(typeof j.prompt === 'string' && {
      prompt: j.prompt.replace(/@upload:(u\d{1,3})(?![\w/-])/g, (m, id) => (tokens[id] ? (tokens[id].startsWith('@') ? tokens[id] : `@${tokens[id]}`) : m)),
    }),
    refs: (j.refs ?? []).map((t) => {
      if (!String(t).startsWith('upload:')) return t
      const id = String(t).slice(7)
      return tokens[id] ?? `pending:${submit.id}/${id}`
    }),
  }))
}

/** Rows of a submitted batch, checked against the registries as they are now. */
async function checkSubmit(req, { entities, assets }) {
  const rows = await jobsOf(req)
  if (rows.length === 0) fail('the batch has no rows')
  if (rows.length > 200) fail('at most 200 rows in one batch')
  return checkBatch(rows, { entities, assets, cfg, allowNew: true, provider: providerFor(req) })
}

/**
 * File the images a Regenerate request carries, the way a Review decision's
 * uploads are filed (worker.mjs fileDecisionUploads). Keyed by request id in
 * FILINGS.jsonl, so a retry after a crash reuses what was filed. A bad upload
 * refuses the request before any of them is filed.
 * Returns { uploadId: '@KIND-NNN/Vnn' }.
 */
async function fileRequestUploads(req, uploads) {
  const tokens = {}
  if (uploads.length === 0) return tokens
  for (const f of await readJsonl(P.filings)) {
    if (f.requestId === req.id && f.ok && f.uploadId) tokens[f.uploadId] = f.token
  }
  try {
    await checkUploads(uploads, new Set(Object.keys(tokens)))
    for (const u of uploads) {
      if (tokens[u.id]) continue
      const filed = await fileUpload(u, { id: req.id, reviewer: req.reviewer })
      tokens[u.id] = filed.token
      await appendJsonl(P.filings, {
        requestId: req.id, uploadId: u.id, ok: true, token: filed.token,
        entity: filed.entity, filename: filed.filename, ts: new Date().toISOString(),
      })
    }
  } catch (e) {
    if (e instanceof FilingError) fail(e.message)
    throw e
  }
  // Every file has moved into the index; drop the emptied working folder.
  await fs.rmdir(path.join(P.uploads, req.id)).catch(() => {})
  return tokens
}

const HANDLERS = {
  async 'batch.submit'(req) {
    if (!req.batchId) fail('missing batchId')
    // Files added on the Prompts page are checked now and filed at approval.
    const uploads = Array.isArray(req.uploads) ? req.uploads : []
    if (uploads.length) {
      try {
        await checkUploads(uploads)
      } catch (e) {
        if (e instanceof FilingError) fail(e.message)
        throw e
      }
    }
    const { ok, bad, newEntities } = await checkSubmit(req, await registries())
    const jobs = [
      ...ok.map((r) => ({ key: r.key, ok: true, target: r.targetId, jobId: newJobId() })),
      ...bad.map(([at, reason, key]) => ({ key: key ?? at, ok: false, reason, target: '', jobId: '' })),
    ]
    if (ok.length === 0) {
      // Each row's own reason is recorded (the validated event) before the refusal,
      // so the page can show it on the row rather than one long joined message.
      await emit({ batchId: req.batchId, reqId: req.id, event: 'validated', jobs, newEntities: [] })
      fail(`no row can run: ${bad.map(([at, why]) => `${at}: ${why}`).join('; ').slice(0, 600)}`)
    }
    await emit({ batchId: req.batchId, reqId: req.id, event: 'validated', jobs, newEntities: newEntities.map((n) => ({ key: n.key, kind: n.kind, slug: n.slug })) })
    await log(`BATCH ${req.batchId} validated: ${ok.length} ok, ${bad.length} skipped`)
  },

  async 'batch.approve'(req, { state, dry }) {
    const events = await readJsonl(P.jobRequestResults)
    const st = foldBatch(events, req.batchId)
    if (st.status !== 'priced') fail(`batch is ${st.status}, not priced`)
    // Never spend without a price: an unpriced row would reach the queue with no
    // figure to check against either ceiling.
    const unpriced = Number(st.priced?.unpriced ?? 0)
    if (unpriced > 0) {
      const why = [...new Set(Object.values(st.priceErrors))].join('; ')
      fail(`${unpriced} row(s) could not be priced${why ? ` (${why})` : ''}; discard the batch, fix them and submit again`)
    }
    const submit = (await readJsonl(P.jobRequests)).find((r) => r.type === 'batch.submit' && r.batchId === req.batchId)
    if (!submit) fail('the submission for this batch is missing')
    // The provider it was priced on, whatever the switch said when Approve was clicked.
    const provider = providerFor(submit)
    const moved = approvalProblem(req, provider, st.priced)
    if (moved) fail(moved)
    if (dry) {
      await log(`DRY-RUN would approve ${req.batchId} (${provider === 'api' ? formatAmount(amountOf(st.priced)) : `${st.priced?.total} credits`})`)
      return
    }

    // New entity and scene numbers are handed out below: never on top of another
    // machine's unpulled index (git-guard.mjs). A plain Error, so the approve is
    // held and retried after the pull, not refused.
    if (await remoteChangedIndex()) throw new Error(PULL_FIRST)

    // The pictures sent with the batch go into the index now, the way a Review
    // upload is filed, before anything is numbered or queued. Filed before (a retry
    // after a crash) means reused, never filed twice.
    const uploads = Array.isArray(submit.uploads) ? submit.uploads : []
    if (uploads.length) await fileRequestUploads(submit, uploads)

    // Snapshot the entity registry as text: if anything below fails half-way
    // it is put back byte for byte and the request is retried, never half-applied.
    const entitiesText = await readText(P.entities)
    const { header, rows: eRows } = parseCsv(entitiesText)
    const { rows: assets } = await readCsv(P.manifest)

    // Rows this batch reserved in an earlier, interrupted approve are adopted,
    // not counted as clashes: the same proposal gets the same number back.
    const mine = eRows.filter((e) => String(e.description).includes(`Reserved by ${req.batchId}`))
    const others = eRows.filter((e) => !mine.includes(e))
    const { ok, bad } = await checkBatch(await jobsOf(submit), { entities: others, assets, cfg, allowNew: true, provider })
    const jobIdFor = new Map((st.validated?.jobs ?? []).filter((j) => j.ok).map((j) => [j.key, j.jobId]))
    if (ok.some((r) => !jobIdFor.has(r.key))) fail('a row changed since validation; submit the batch again')
    const brokeSince = bad.filter(([, , key]) => jobIdFor.has(key))
    if (brokeSince.length) fail(`no longer valid: ${brokeSince.map(([at, why]) => `${at}: ${why}`).join('; ')}`)

    const assigned = []
    const idFor = new Map() // NEW/KIND/SLUG -> reserved id
    try {
      for (const r of ok) {
        if (!r.targetId.startsWith('NEW/')) continue
        const [, kind, slug] = r.targetId.split('/')
        let row = mine.find((e) => e.kind === kind && e.slug === slug)
        if (!row) {
          row = reserveEntity(eRows, {
            kind, slug, name: r.newEntity?.name, description: r.newEntity?.description
              ? `${String(r.newEntity.description).trim()} (Reserved by ${req.batchId}.)`
              : null, by: req.batchId,
          })
        }
        idFor.set(r.targetId, row.id)
        assigned.push({ key: r.key, proposal: r.targetId, id: row.id, shortId: row.short_id })
      }
      if (assigned.length) await writeCsv(P.entities, eRows, header)

      const present = new Map((await readJsonl(P.queue)).map((q) => [q.jobId, q]))

      // NEXT/EPnnn rows take the next free scenes, in row order, past every scene
      // already queued or on disk and every explicit shot in this batch. A row that
      // an interrupted approve already queued keeps the scene it got then.
      const isNext = (r) => NEXT_SCENE_RX.test(r.targetId)
      const sceneFor = assignScenes(
        ok.filter((r) => isNext(r) && !present.has(jobIdFor.get(r.key))),
        [...(await usedShotIds()), ...ok.filter((r) => !isNext(r)).map((r) => r.targetId)],
        CODE,
      )
      for (const r of ok.filter(isNext)) {
        const id = present.get(jobIdFor.get(r.key))?.target ?? sceneFor.get(r.key)
        sceneFor.set(r.key, id)
        assigned.push({ key: r.key, proposal: r.targetId, id, shortId: stripCode(CODE, id) })
      }

      const jobIds = {}
      let queued = 0
      for (const r of ok) {
        const jobId = jobIdFor.get(r.key)
        jobIds[r.key] = jobId
        if (present.has(jobId)) continue // a crash between the append and the state write: already queued
        const targetId = sceneFor.get(r.key) ?? idFor.get(r.targetId) ?? r.targetId
        await appendJsonl(P.queue, makeJob(r, { jobId, enqueuedBy: 'panel:batch', batchId: req.batchId, targetId, provider }))
        queued++
      }
      const total = (provider === 'api' ? st.priced?.totalUsd : st.priced?.total) ?? null
      const ceilingNote = await ceilingNoteFor(provider, total)
      await emit({
        batchId: req.batchId, reqId: req.id, event: 'queued', jobIds, assigned,
        ...(provider === 'api' ? { total: null, totalUsd: total, provider } : { total }),
        ...(ceilingNote && { ceilingNote }),
      })
      await log(`BATCH ${req.batchId} approved: ${queued} job(s) queued${assigned.length ? `, reserved ${assigned.map((a) => a.id).join(', ')}` : ''}`)
    } catch (e) {
      await restoreText(P.entities, entitiesText).catch((r) => log(`ROLLBACK entities failed: ${r.message}`))
      throw e
    }
  },

  // The reference studio (worker/lib/studio.mjs).
  ...studioHandlers({ fail, emit: (e) => emit(e), getCfg: () => cfg }),

  // The Upscale button on Review (worker/lib/upscale.mjs).
  ...upscaleHandlers({ fail, emit: (e) => emit(e), getCfg: () => cfg }),

  // "Upload a video" on Review (worker/lib/video-upload.mjs).
  ...videoUploadHandlers({ fail, emit: (e) => emit(e) }),

  /** Fetch the Higgsfield model list again (Prompts page, "Refresh models"). */
  async 'models.refresh'(req, { dry }) {
    if (dry) { await log('DRY-RUN would refresh the model list'); return }
    const r = await refreshCatalog({ log })
    if (!r.ok) {
      if (/another worker/.test(r.error ?? '')) return // that worker's refresh answers this request too
      fail(r.error)
    }
    await emit({ batchId: null, reqId: req.id, event: 'models', count: r.count, usable: r.usable })
  },

  async 'batch.discard'(req) {
    const st = foldBatch(await readJsonl(P.jobRequestResults), req.batchId)
    if (st.status === 'queued') fail('already queued; jobs cannot be un-queued from here')
    if (st.status === 'discarded') fail('already discarded')
    await emit({ batchId: req.batchId, reqId: req.id, event: 'discarded' })
    await log(`BATCH ${req.batchId} discarded`)
  },

  /**
   * Run an accepted take's job again. The queue record is the source of
   * truth: the staging sidecar leaves with the file when a take is promoted.
   * The request may change the prompt, references, model, first render,
   * look, parameters and sound; anything it does not name is kept as it was.
   */
  async regenerate(req, { state, dry }) {
    const queue = await readJsonl(P.queue)
    const src = queue.find((q) => q.jobId === req.jobId)
    if (!src) fail(`job ${req.jobId} is not in the queue file`)
    if (src.upscale) fail(`${req.jobId} is an upscaled copy of ${src.parentJobId}; regenerate that one instead`)
    if (src.uploaded) fail(`${req.jobId} is an uploaded video, not made from a prompt, so it cannot be regenerated`)
    if (!(await generatedAnywhere(req.jobId, state))) fail(`job ${req.jobId} has not generated yet`)

    const provider = providerFor(req)
    const model = String(req.model || src.model)
    requireModel(provider, model)
    let stage = req.stage === 'draft' || req.stage === 'final' ? req.stage : (src.stage ?? null)
    // A model with no resolution steps renders once; an image model has no stage at all.
    if (!isVideoModel(model, provider) || !hasDraftStage(model, provider)) stage = null
    else if (!stage) stage = 'draft'
    const variant = String(req.variant || src.variant || 'V01').toUpperCase()
    if (!/^V\d{2}$/.test(variant)) fail(`look '${variant}' is not V01, V02, ...`)
    let basePrompt = String(req.prompt ?? '').trim() || (src.basePrompt ?? src.prompt)
    const asked = Array.isArray(req.refs) ? [...new Set(req.refs.map((r) => String(r).trim()).filter(Boolean))] : (src.refs ?? [])
    const uploads = Array.isArray(req.uploads) ? req.uploads : []
    const uploadIds = new Set(uploads.map((u) => u.id))
    const { entities, assets } = await registries()
    for (const token of asked) {
      if (token.startsWith('upload:')) {
        if (!uploadIds.has(token.slice(7))) fail(`reference ${token} has no matching upload`)
        continue
      }
      const r = await resolveRef(token, entities, assets)
      if (!r.ok) fail(`reference ${token}: ${r.reason}`)
    }
    const params = { ...(src.params ?? {}) }
    // Going from draft to final (or back) moves the resolution with it, unless the request sets one.
    if (isVideoModel(model, provider) && (stage !== (src.stage ?? null) || model !== src.model)) {
      const r = stageResolution(model, stage, cfg, provider)
      if (r) params.resolution = r
      else delete params.resolution
    }
    if (req.params && typeof req.params === 'object') {
      for (const [k, v] of Object.entries(req.params)) if (v !== undefined && v !== null && v !== '') params[k] = v
    }
    if (isVideoModel(model, provider)) {
      if (typeof req.sound === 'boolean') params.generate_audio = req.sound
    } else {
      delete params.generate_audio; delete params.duration; delete params.resolution
    }
    if (dry) {
      try {
        for (const line of await checkUploads(uploads)) await log(`DRY-RUN would file ${line}`)
      } catch (e) {
        if (!(e instanceof FilingError)) throw e
        await log(`DRY-RUN filing would FAIL for ${req.id}: ${e.message}`)
      }
      await log(`DRY-RUN would regenerate ${req.jobId}`)
      return
    }

    // Images added in the dialog are filed into the index first, exactly as a
    // Review upload is, and only then is anything queued. Filed before (a retry
    // after a crash) means reused, never filed twice.
    const filedAs = await fileRequestUploads(req, uploads)
    const refs = []
    for (const raw of asked) {
      const token = raw.startsWith('upload:') ? filedAs[raw.slice(7)] : raw
      if (!token) fail(`reference ${raw} points at an upload that was not filed`)
      if (!refs.includes(token)) refs.push(token)
    }
    if (uploads.length) {
      const now = await registries()
      for (const token of refs) {
        const r = await resolveRef(token, now.entities, now.assets)
        if (!r.ok) fail(`reference ${token}: ${r.reason}`)
      }
    }
    const withFiled = (text) => String(text).replace(/@upload:(u\d{1,3})(?![\w/-])/g, (m, id) => filedAs[id] ?? m)
    basePrompt = withFiled(basePrompt)

    const jobId = newJobId()
    const note = withFiled(String(req.note ?? '').trim())
    const changed = []
    if (basePrompt !== (src.basePrompt ?? src.prompt)) changed.push('prompt')
    if (JSON.stringify(refs) !== JSON.stringify(src.refs ?? [])) changed.push('refs')
    if (model !== src.model) changed.push(`model ${model}`)
    if (stage !== (src.stage ?? null)) changed.push(`stage ${stage}`)
    if (variant !== String(src.variant || 'V01').toUpperCase()) changed.push(`look ${variant}`)
    await appendJsonl(P.queue, {
      jobId,
      provider,
      parentJobId: src.jobId,
      attempt: (src.attempt ?? 1) + 1,
      stage,
      target: await currentShotId(src.target),
      variant,
      model,
      prompt: basePrompt,
      basePrompt,
      params,
      refs,
      revisionNotes: regenerateNotes(src, basePrompt, note),
      label: src.label ?? null,
      enqueuedAt: new Date().toISOString(),
      enqueuedBy: 'panel:regenerate',
    })
    await emit({ batchId: null, reqId: req.id, event: 'queued', jobIds: { [req.jobId]: jobId }, assigned: [], total: null })
    await log(`REGENERATE ${req.jobId} -> ${jobId} (attempt ${(src.attempt ?? 1) + 1})${changed.length ? ` changed: ${changed.join(', ')}` : ''}${note ? ` note: ${note}` : ''}`)
  },

  /**
   * Send an earlier draft take to 1080p, whenever, whatever became of it on Review. It queues exactly the
   * final that accepting the draft would have (buildFinalJob, shared with worker.mjs): the draft finished
   * itself where Higgsfield allows, else a new generation with the draft's exact prompt and images. Priced
   * and held by the spend ceiling like every job; once per draft.
   */
  async finalize(req, { state, dry }) {
    const queue = await readJsonl(P.queue)
    const src = queue.find((q) => q.jobId === req.jobId)
    if (!src) fail(`job ${req.jobId} is not in the queue file`)
    if (!(await generatedAnywhere(req.jobId, state))) fail(`job ${req.jobId} has not generated yet`)
    // The staging sidecar is kept whatever became of the take (a denied or approved draft's file moves, job.json stays).
    // Without it, the queue record stands in: a new 1080p from the same prompt and references, never a finish of the draft.
    const sidecar = (await findSidecar(req.jobId)) ?? sidecarFromQueue(src)
    const why = finalizeProblem({ src, sidecar })
    if (why) fail(why.charAt(0).toUpperCase() + why.slice(1))
    const provider = providerFor(req)
    requireModel(provider, sidecar.model)
    // Every send is priced and spends: a second one while an earlier 1080p of this draft is still waiting or
    // generating must have been confirmed as "another" (`again`), never come from a double click.
    const have = await finalsOf(queue, req.jobId, (id) => generatedAnywhere(id, state))
    if (have.pending && req.again !== true) fail(`${req.attemptNumber ? `attempt ${req.attemptNumber}` : 'this attempt'} already has a 1080p waiting or generating (${have.made} made); confirm "another 1080p" to make one more`)
    const entry = modelEntry(loadCatalog(provider), sidecar.model)
    const finalRes = stageResolution(sidecar.model, 'final', cfg, provider, req.resolution)
    // Never a cheaper or dearer final than the one confirmed.
    if (req.resolution && finalRes !== req.resolution) fail(`${sidecar.model} has no ${req.resolution} here; it takes ${entry?.stages?.options.join(', ') ?? 'one resolution'}`)
    if (dry) { await log(`DRY-RUN would send draft ${req.jobId} to ${finalRes ?? 'its own resolution'}`); return }

    const jobId = newJobId()
    const { record, convert, reuse } = buildFinalJob({
      jobId, decision: {}, sidecar, refs: sidecar.refs ?? [], entry, cfg, params: { ...(sidecar.params ?? {}) }, finalRes,
      target: await currentShotId(sidecar.target), enqueuedBy: 'panel:finalize',
      version: have.made + 1, fromAttempt: Number.isFinite(req.attemptNumber) ? req.attemptNumber : null,
      // The first may finish the exact draft; once any final of it has, or exists, the rest are new generations.
      noConvert: have.made > 0,
    })
    await appendJsonl(P.queue, { ...record, provider })
    await emit({ batchId: null, reqId: req.id, event: 'queued', jobIds: { [req.jobId]: jobId }, assigned: [], total: null })
    await log(`FINALIZE ${req.jobId} -> ${jobId} (final v${have.made + 1}${req.attemptNumber ? `, from attempt ${req.attemptNumber}` : ''}) at ${finalRes ?? 'its own resolution'}${convert ? ' by finishing the draft itself (no new generation)' : reuse ? " as a new generation with the draft's exact prompt" : ''}`)
  },

  /**
   * Run a generation that failed (no take came back) again, exactly as queued,
   * on this machine. The same attempt, since the failed one produced nothing to
   * judge; chained to it through parentJobId so its history reads through. Priced
   * before it is created, like every job (worker.mjs). Once per failure: a second
   * Retry, from here or another machine's panel after a sync, is refused.
   * Refused too while the API submission is still on record: a retry is a new job
   * id, so a new Idempotency-Key, and could buy the same thing twice.
   */
  async 'job.retry'(req, { state, dry }) {
    const queue = await readJsonl(P.queue)
    const src = queue.find((q) => q.jobId === req.jobId)
    if (!src) fail(`job ${req.jobId} is not in the queue file`)
    const failures = await failedAnywhere(state)
    if (!failures.has(req.jobId)) fail(`job ${req.jobId} did not fail, so there is nothing to retry`)
    const sentBy = providerOf(src)
    if (sentBy && await providerForJob(src).pending(req.jobId)) {
      const by = providerForJob(src).service ?? 'Higgsfield'
      fail(`job ${req.jobId} may already have been bought: its ${by} API submission record is kept (queue/api/${req.jobId}.json). Check the ${by} console; to run it again anyway, delete that file and press Retry`)
    }
    // The record stays on the computer that sent it, so another one cannot see whether it is still there.
    if (ownerOf(src) !== 'mine' && String(failures.get(req.jobId)).startsWith('DO NOT RETRY BLINDLY')) {
      fail(`job ${req.jobId} may already have been bought: check the Higgsfield console, and retry it on the computer that sent it`)
    }
    const again = queue.find((q) => q.retryOf === req.jobId)
    if (again) fail(`job ${req.jobId} was already retried as ${again.jobId}`)
    // An adoption only fetches what already exists, so it stays where that was made.
    const provider = providerFor(src.adoptHfJobId ? src : req)
    if (!src.adoptHfJobId && !src.upscale) requireModel(provider, src.model)
    if (dry) { await log(`DRY-RUN would retry ${req.jobId}`); return }

    const jobId = newJobId()
    const { machine: _m, enqueuedAt: _e, enqueuedBy: _b, ...rest } = src
    // A draft can only be finished by the provider that made it; elsewhere it is a new generation.
    if (provider !== providerOf(src)) delete rest.draftJobId
    await appendJsonl(P.queue, {
      ...rest,
      jobId,
      provider,
      parentJobId: src.jobId,
      retryOf: src.jobId,
      attempt: src.attempt ?? 1,
      target: await currentShotId(src.target),
      enqueuedAt: new Date().toISOString(),
      enqueuedBy: 'panel:retry',
    })
    await emit({ batchId: null, reqId: req.id, event: 'queued', jobIds: { [req.jobId]: jobId }, assigned: [], total: null })
    await log(`RETRY ${req.jobId} -> ${jobId}`)
  },

  /**
   * Bring in a take Higgsfield made for a job the worker recorded as failed (the
   * CLI reported an error after the job had been accepted). Queued as an adoption:
   * the worker fetches that Higgsfield job instead of creating one, so nothing is
   * spent, and files it like any take. Refused unless the job failed, the
   * Higgsfield job is the same model, and no ledger row or queued adoption has it yet.
   */
  async 'job.adopt'(req, { state, dry }) {
    const queue = await readJsonl(P.queue)
    const src = queue.find((q) => q.jobId === req.jobId)
    if (!src) fail(`job ${req.jobId} is not in the queue file`)
    cliOnly(src, 'Bringing in a take')
    if (!(await failedAnywhere(state)).has(req.jobId)) fail(`job ${req.jobId} did not fail; its take is already here`)
    const hfJobId = String(req.hfJobId ?? '').trim()
    if (!/^[0-9a-f-]{16,}$/i.test(hfJobId)) fail(`'${hfJobId}' is not a Higgsfield job id`)
    if (queue.some((q) => q.adoptHfJobId === hfJobId)) fail(`Higgsfield job ${hfJobId} is already being brought in`)
    const { rows } = await readLedger()
    if (rows.some((r) => r.hf_job_id === hfJobId)) fail(`Higgsfield job ${hfJobId} is already in the ledger`)
    const got = await hfJson(['generate', 'get', hfJobId], { timeoutMs: 60_000 })
    if (got.code !== 0) fail(`Higgsfield does not know job ${hfJobId}: ${(got.stderr || got.stdout).trim().slice(0, 200)}`)
    if (got.json?.job_type && got.json.job_type !== src.model) fail(`Higgsfield job ${hfJobId} is ${got.json.job_type}, not ${src.model}`)
    if (dry) { await log(`DRY-RUN would adopt ${hfJobId} for ${req.jobId}`); return }

    const jobId = newJobId()
    const { machine: _m, enqueuedAt: _e, enqueuedBy: _b, ...rest } = src
    await appendJsonl(P.queue, {
      ...rest, jobId, provider: 'cli', parentJobId: src.jobId, adoptHfJobId: hfJobId,
      target: await currentShotId(src.target), enqueuedAt: new Date().toISOString(), enqueuedBy: 'panel:adopt',
    })
    await emit({ batchId: null, reqId: req.id, event: 'queued', jobIds: { [req.jobId]: jobId }, assigned: [], total: null })
    await log(`ADOPT QUEUED ${req.jobId}: Higgsfield job ${hfJobId} -> ${jobId}`)
  },

  /**
   * Bring in generations made on Higgsfield's own website (outside the panel), so
   * their takes reach Review and their real cost reaches the ledger and the spend
   * ceiling. Each item names the Higgsfield job, the shot it belongs to and the
   * credits the account was charged (from `account transactions`). Queued as an
   * adoption (see 'job.adopt'): the worker fetches the finished job instead of
   * creating one, so nothing new is spent; `importedCost` is what its ledger row
   * records, and `originalAt` dates that row when Higgsfield made the job, so old
   * spend does not count as spend from this minute. Refused per item unless the
   * job finished, and when the ledger or the queue already has it.
   */
  async 'job.import'(req, { dry }) {
    cliOnly(req, 'Importing generations')
    const items = Array.isArray(req.items) ? req.items : []
    if (items.length === 0) fail('nothing to import')
    const queue = await readJsonl(P.queue)
    const { rows } = await readLedger()
    const seen = new Set([...queue.map((q) => q.adoptHfJobId), ...rows.map((r) => r.hf_job_id)].filter(Boolean))
    const made = []
    for (const it of items) {
      const hfJobId = String(it.hfJobId ?? '').trim()
      if (!/^[0-9a-f-]{16,}$/i.test(hfJobId)) fail(`'${hfJobId}' is not a Higgsfield job id`)
      if (seen.has(hfJobId)) { await log(`IMPORT ${hfJobId} skipped: already in the queue or the ledger`); continue }
      if (!isShotId(it.target)) fail(`${hfJobId}: '${it.target}' is not a shot id`)
      const cost = Number(it.cost)
      if (!Number.isFinite(cost) || cost < 0) fail(`${hfJobId}: no credit cost given`)
      const got = await hfJson(['generate', 'get', hfJobId], { timeoutMs: 60_000 })
      if (got.code !== 0) fail(`Higgsfield does not know job ${hfJobId}: ${(got.stderr || got.stdout).trim().slice(0, 200)}`)
      const hf = got.json ?? {}
      if (String(hf.status ?? '').toLowerCase() !== 'completed') fail(`${hfJobId} is ${hf.status}, not completed, so there is no take to bring in`)
      const hp = hf.params ?? {}
      const prompt = String(hp.prompt ?? '')
      made.push({
        jobId: newJobId(), provider: 'cli', parentJobId: null, attempt: 1,
        stage: hp.draft ? 'draft' : 'final',
        target: it.target, variant: it.variant ?? 'V01', model: hf.job_type,
        prompt, basePrompt: prompt, sentPrompt: prompt,
        params: {
          ...(hp.aspect_ratio && { aspect_ratio: hp.aspect_ratio }),
          ...(hp.duration && { duration: hp.duration }),
          ...(hp.resolution && { resolution: hp.resolution }),
          ...(typeof hp.generate_audio === 'boolean' && { generate_audio: hp.generate_audio }),
        },
        refs: [], revisionNotes: [], label: it.label ?? null,
        adoptHfJobId: hfJobId, importedCost: cost, originalAt: hf.created_at ?? null,
        enqueuedAt: new Date().toISOString(), enqueuedBy: 'panel:import',
      })
      seen.add(hfJobId)
    }
    if (dry) { await log(`DRY-RUN would import ${made.length} Higgsfield job(s)`); return }
    const jobIds = {}
    for (const j of made) {
      await appendJsonl(P.queue, j)
      jobIds[j.adoptHfJobId] = j.jobId
      await log(`IMPORT QUEUED ${j.adoptHfJobId} -> ${j.jobId} ${j.target} ${j.importedCost} credits`)
    }
    await emit({ batchId: null, reqId: req.id, event: 'queued', jobIds, assigned: [], total: null })
  },

  /**
   * Take a failed generation off the Queue page. Nothing to do here: the panel
   * hides a failure once this request is in the log, on every machine. Kept as
   * a handler so it is settled, not retried as an unknown type.
   */
  async 'job.dismiss'(req) {
    await dropUpscaleSource((await readJsonl(P.queue)).find((q) => q.jobId === req.jobId))
    await log(`REMOVED failed job ${req.jobId} from the Queue page`)
  },

  /**
   * Take a queued job out before it generates: a requeue sent twice, a prompt
   * that changed its mind. Only while it waits: once it is running or in the
   * ledger it has been sent and is paid for. Recorded as a failure saying it was
   * cancelled, so the Queue page shows it (and can dismiss it). The drain loop
   * checks processedJobs again under GENERATE_LOCK, so a job starting this
   * moment is either cancelled or running, never both.
   */
  async 'job.cancel'(req, { state, dry }) {
    const queue = await readJsonl(P.queue)
    const job = queue.find((q) => q.jobId === req.jobId)
    if (!job) fail(`job ${req.jobId} is not in the queue file`)
    if ((state.processedJobs ?? []).includes(req.jobId)) fail(`job ${req.jobId} has already run or been settled; nothing to cancel`)
    if (isRunning(req.jobId)) fail(`job ${req.jobId} is generating now; it cannot be cancelled`)
    // An API submission is on record before it is sent: it may already be bought.
    const provider = providerOf(job)
    if (provider && await providerForJob(job).pending(req.jobId)) fail(`job ${req.jobId} was already sent to the ${providerForJob(job).service ?? 'Higgsfield'} API (a submission record is kept for it); it cannot be cancelled`)
    const { rows } = await readLedger()
    if (rows.some((r) => r.job_id === req.jobId)) fail(`job ${req.jobId} was already sent to Higgsfield (ledger)`)
    if (dry) { await log(`DRY-RUN would cancel ${req.jobId}`); return }
    state.processedJobs.push(req.jobId)
    const why = `cancelled before it ran${req.reason ? `: ${req.reason}` : ''}`
    state.failedJobs = { ...(state.failedJobs ?? {}), [req.jobId]: { reason: why, at: new Date().toISOString() } }
    await log(`CANCELLED ${req.jobId} ${job.target ?? ''} before it ran${req.reason ? ` (${req.reason})` : ''}`)
  },
}

/**
 * The staging sidecar (job.json) of a generated job: what the take was sent, kept in
 * _staging/<hf job id>/ after the take itself is decided and moved. Null when there is none.
 */
export async function findSidecar(jobId) {
  let dirs = []
  try { dirs = await fs.readdir(P.staging) } catch { return null }
  for (const d of dirs) {
    try {
      const j = JSON.parse((await fs.readFile(path.join(P.staging, d, 'job.json'), 'utf8')).replace(/^\uFEFF/, ''))
      if (j?.jobId === jobId) return j
    } catch { /* not a job folder, or mid-write */ }
  }
  return null
}

/** What the queue record alone says of a take whose staging sidecar is gone. No `sentRefs` or `hfDraft`, so it is never finished, only generated again. */
export function sidecarFromQueue(src) {
  return {
    jobId: src.jobId, parentJobId: src.parentJobId ?? null, attempt: src.attempt ?? 1, stage: src.stage ?? null,
    target: src.target, variant: src.variant, model: src.model, prompt: src.basePrompt ?? src.prompt,
    basePrompt: src.basePrompt ?? src.prompt, params: src.params ?? {}, refs: src.refs ?? [],
    revisionNotes: src.revisionNotes ?? [], label: src.label ?? null,
  }
}

/** Why an earlier draft cannot be sent to 1080p, or null when it can. A draft may be sent any number of times. */
export function finalizeProblem({ src, sidecar }) {
  if (!src) return 'that job is not in the queue file'
  if (src.stage !== 'draft' || sidecar?.stage !== 'draft') return 'only a draft take can be sent to 1080p'
  return null
}

/**
 * The 1080p finals a draft already has, oldest first (`made` of them), and whether one is still waiting or
 * generating (`pending`). `isDone(jobId)` says a job has generated. The next one is version made+1.
 */
export async function finalsOf(queue, jobId, isDone) {
  const finals = queue
    .filter((q) => q.parentJobId === jobId && q.stage === 'final' && !q.upscale)
    .sort((a, b) => String(a.enqueuedAt ?? '').localeCompare(String(b.enqueuedAt ?? '')))
  let pending = false
  for (const f of finals) if (!(await isDone(f.jobId))) pending = true
  return { finals, made: finals.length, pending, finishedItself: finals.some((f) => f.draftJobId) }
}

// Last retryable error per request, so a locked file is logged once, not every few seconds.
const retrying = new Map()

/**
 * Handle every request the panel has appended and the worker has not seen.
 * Fast: validation and approval only. The caller holds the registry lock.
 * Returns how many requests were settled.
 */
export async function runJobRequests(state, { dry = false } = {}) {
  const reqs = await readJsonl(P.jobRequests)
  state.processedRequests ??= []
  const seen = new Set(state.processedRequests)
  let count = 0
  const ownerOfReq = requestOwners(reqs)
  for (const req of reqs.filter((r) => r && r.id && !seen.has(r.id))) {
    // Another machine's request is its worker's to act on; one from an older panel, nobody's.
    const owner = ownerOfReq(req)
    if (owner === 'other') continue
    if (owner === 'old') {
      if (dry) continue
      await emit({
        batchId: req.batchId ?? null, reqId: req.id, event: 'rejected',
        scope: req.type === 'batch.submit' ? 'batch' : 'request', reason: OLD_PANEL,
        ...(req.sessionId && { sessionId: req.sessionId }), ...(req.genId && { genId: req.genId }),
      })
      await log(`JOB REQUEST ${req.id} ${req.type} skipped: ${OLD_PANEL}`)
      state.processedRequests.push(req.id)
      count++
      continue
    }
    const handler = HANDLERS[req.type]
    try {
      if (!handler) fail(`unknown request type '${req.type}'`)
      await handler(req, { state, dry })
      // In dry mode an approve or regenerate is only described; leave it for a real run.
      // A dry run only describes what spends or files; leave those for a real run.
      const spendsOrFiles = ['batch.approve', 'regenerate', 'finalize', 'job.retry', 'job.adopt', 'job.import', 'studio.approve', 'studio.pick', 'studio.close', 'upscale.approve', 'video.upload'].includes(req.type)
      if (dry && spendsOrFiles) continue
      state.processedRequests.push(req.id)
      retrying.delete(req.id)
      count++
    } catch (e) {
      if (!(e instanceof RequestError)) {
        if (retrying.get(req.id) !== e.message) {
          await log(`ERROR job request ${req.id} (${req.type}), will retry: ${e.message}`)
          // A studio request's error names its session and try, so the open studio
          // shows it instead of waiting on "Pricing..." (lib/studio.ts folds it).
          await emit({
            batchId: req.batchId ?? null, reqId: req.id, event: 'error', reason: e.message,
            ...(req.sessionId && { sessionId: req.sessionId }), ...(req.genId && { genId: req.genId }),
          })
        }
        retrying.set(req.id, e.message)
        continue
      }
      retrying.delete(req.id)
      await emit({
        batchId: req.batchId ?? null, reqId: req.id, event: 'rejected',
        scope: req.type === 'batch.submit' ? 'batch' : 'request', reason: e.message,
      })
      await log(`JOB REQUEST ${req.id} ${req.type} refused: ${e.message}`)
      state.processedRequests.push(req.id)
      count++
    }
  }
  return count
}

/** Price reference-studio tries (worker/lib/studio.mjs), with this module's result log. */
export function priceStudioTries(state, { exclusive } = {}) {
  return priceStudio(state, { emit, cfg, exclusive })
}

/** Price the upscales asked for on Review. */
export function priceUpscaleAsks(state) {
  return priceUpscales(state, { emit, cfg })
}

// Batches being priced right now, so a pass and the watcher never price one twice.
const inFlight = new Set()
// The provider problem each waiting batch was last told about: said once per batch, not
// once for the whole worker (which left every batch after the first with no reason).
const cliWarned = new Map()

/** A batch's events as they are now: read fresh, since the page and the other pass append too. */
async function batchNow(batchId) {
  return foldBatch(await readJsonl(P.jobRequestResults), batchId)
}

/**
 * Price every validated batch with its provider's estimate (`generate cost`, or
 * the API's /estimate), one job at a time, with
 * no lock held: a cost call takes seconds and a batch can have dozens. Only
 * the registry read for planning runs under `exclusive`.
 */
export async function priceBatches(state, { dry = false, exclusive = (fn) => fn() } = {}) {
  const processed = new Set(state.processedRequests ?? [])
  // Only this machine's batches: another machine's worker prices its own, with its own account.
  const submits = (await readJsonl(P.jobRequests)).filter((r) => r.type === 'batch.submit' && processed.has(r.id) && ownerOf(r) === 'mine')
  if (submits.length === 0) return 0
  const events = await readJsonl(P.jobRequestResults)
  let priced = 0
  // A provider found not ready is not asked again this pass: a bad answer is never cached and
  // can take half a minute, which every batch behind it, on either provider, would wait out.
  const down = new Map()

  for (const submit of submits) {
    if (!['validated', 'pricing'].includes(foldBatch(events, submit.batchId).status)) continue
    if (inFlight.has(submit.batchId)) continue
    inFlight.add(submit.batchId)
    try {
      // Read again now that this batch is ours: the other pass may have just priced it.
      const st = await batchNow(submit.batchId)
      if (st.status !== 'validated' && st.status !== 'pricing') continue
      const name = providerOf(submit)
      if (!name) continue // refused at submit; nothing to price it with
      const provider = getProvider(name)
      const api = name === 'api'
      const ready = down.get(name) ?? await provider.ready()
      if (!ready.ok) {
        down.set(name, ready)
        if (cliWarned.get(submit.batchId) !== sameProblem(ready.reason)) {
          await emit({ batchId: submit.batchId, reqId: submit.id, event: 'error', reason: `${ready.reason}; the batch is priced once that is fixed` })
          await log(`HOLD pricing ${submit.batchId}: ${ready.reason}`)
          cliWarned.set(submit.batchId, sameProblem(ready.reason))
        }
        continue
      }
      cliWarned.delete(submit.batchId)
      const okKeys = new Set((st.validated?.jobs ?? []).filter((j) => j.ok).map((j) => j.key))
      const rows = await jobsOf(submit)
      const { ok } = await exclusive(async () => checkBatch(rows, { ...(await registries()), cfg, allowNew: true, provider: name }))
      let total = 0
      let unpriced = 0
      for (const row of ok) {
        if (!okKeys.has(row.key)) continue
        let price = st.prices[row.key]
        if (price === undefined) {
          const job = makeJob(row, { jobId: 'price', enqueuedBy: 'price', provider: name })
          const plan = await exclusive(async () => { const { entities, assets } = await registries(); return planJob(job, entities, assets, { cfg, priceOnly: true }) })
          let reason = null
          if (plan.skip) { price = null; reason = plan.skip } else {
            const cost = await provider.estimate(plan.model, plan.params, { entry: plan.entry })
            price = cost.amount?.value ?? null
            reason = cost.error
          }
          await emit({
            batchId: submit.batchId, event: 'price', key: row.key,
            ...(api ? { credits: null, usd: price, provider: name } : { credits: price }),
            ...(price == null && { reason }),
          })
          const shown = price == null ? `unknown (${reason})` : api ? formatAmount({ unit: 'usd', value: price }) : `${price} credits`
          await log(`COST ${submit.batchId}/${row.key} ${row.model} = ${shown}`)
        }
        if (price == null) unpriced++
        else total += price
      }
      // Discarded while its rows were being priced: it stays discarded.
      if (BATCH_FINAL.has((await batchNow(submit.batchId)).status)) continue
      if (api) total = roundUsd(total)
      await emit({ batchId: submit.batchId, event: 'priced', ...(api ? { total: null, totalUsd: total, provider: name } : { total }), unpriced })
      await log(`BATCH ${submit.batchId} priced: ${api ? formatAmount({ unit: 'usd', value: total }) : `${total} credits`}${unpriced ? ` (+${unpriced} unpriced)` : ''}${dry ? ' [dry-run: waiting for approval as usual]' : ''}`)
      priced++
    } catch (e) {
      await log(`ERROR pricing ${submit.batchId}: ${e.message}`)
      await emit({ batchId: submit.batchId, event: 'error', reason: `pricing failed: ${e.message}` })
    } finally {
      inFlight.delete(submit.batchId)
    }
  }
  return priced
}
