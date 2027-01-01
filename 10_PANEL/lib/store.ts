import fs from 'node:fs/promises'
import path from 'node:path'
import { cache } from 'react'
import { idRx } from '../worker/lib/ids.mjs'
import { withRevisionNotes } from '../worker/lib/note-shape.mjs'
import { gatherAttempts, latestMade, type GatheredAttempt } from './attempts'
import { lockIsStale, readLock } from '../worker/lib/locks.mjs'
import { STATE_FILE_RX, mergeStates } from './worker-state'
import { listProjects, type Project } from './projects'
import { draftInfo, foldPrices, recordProvider } from './finalize'
import { foldUpscales, type UpscaleView } from './upscale'
import { amountOf, type Amount, type Provider } from './money'
import { parseLedger } from '../worker/lib/spend.mjs'
import { panelProvider } from './job-requests'
import { parseCsv } from './csv'
import { foldReopened } from './review-fold'
import { autostartBlockedReason, stopFlagKind, workersPaused } from './worker-guard'
import { priceKey } from './batch-rules'
import { hasDraft, isVideoModel } from './models'
import { foldEpisodeShots, nextEpisodeId, parseEpisodeDir, type EpisodeInfo } from './episodes'
import { foldStudio, openSessionIds, type StudioSession } from './studio'
import type {
  ArchivedLook, AssetRow, AttemptEntry, FinalOf, BatchStatus, BatchView, Candidate, CatalogEntity, Entity, Filing, IndexOp,
  IndexOpResult, JobRequest, JobRequestEvent, Learning, LibraryData, LibraryEntity, PromptLibraryItem, QueueItem, RegenerationView,
  RegenerateSource, ResolvedReference, ReviewContext, ReviewDecision, LookUse, ShotMove, ShotMoveRequests, ShotMoves, StagingSidecar,
  WorkerStatus,
} from './types'

/** How long a refused move is still worth showing on the page that asked for it. */
const RECENT_FAILURE_MS = 30 * 60 * 1000

/**
 * Read side of the panel. Nothing here is cached across requests — the worker
 * mutates these files underneath us, so a cached read would show Hamed a stale
 * queue. Within one page render a file is read once (readText below): a page
 * and its layout between them ask for state.json and the queue a dozen times.
 *
 * The panel NEVER writes CSVs or moves asset files. It appends JSONL and drops
 * raw uploads into 09_OUTPUT/_uploads (see actions.ts). The worker is the single
 * writer for everything else, including filing those uploads.
 *
 * Every read is of one project (lib/projects.ts), passed in as `pr`.
 */

/**
 * A file as text, '' when it does not exist. Memoised for the length of one
 * server render (React cache), so a render sees one consistent reading of each
 * file. Outside a render -- a server action, a route handler -- it reads the
 * disk every time, so a write followed by a read sees the write. Text, not
 * parsed rows: callers sort and push the arrays they parse, and must not share them.
 */
export const readText = cache(async (file: string): Promise<string> => {
  try {
    return await fs.readFile(file, 'utf8')
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return ''
    throw err
  }
})

/**
 * The last `bytes` of a file, from the first whole line; '' when it does not
 * exist. For worker.log, which is never rotated: the panel only ever wants its
 * recent lines, and reading the whole thing grows slower every day.
 */
export async function readTail(file: string, bytes = 64 * 1024): Promise<string> {
  let fh
  try {
    fh = await fs.open(file, 'r')
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return ''
    throw err
  }
  try {
    const { size } = await fh.stat()
    const start = Math.max(0, size - bytes)
    const buf = Buffer.alloc(size - start)
    await fh.read(buf, 0, buf.length, start)
    const text = buf.toString('utf8')
    return start === 0 ? text : text.slice(text.indexOf('\n') + 1)
  } finally {
    await fh.close()
  }
}

export async function readJsonl<T>(file: string): Promise<T[]> {
  const text = await readText(file)
  const out: T[] = []
  for (const line of text.split('\n')) {
    const t = line.trim()
    if (!t) continue
    try { out.push(JSON.parse(t) as T) } catch { /* skip a torn final line */ }
  }
  return out
}

export async function getEntities(pr: Project): Promise<Entity[]> {
  return parseCsv(await readText(pr.P.entities)) as unknown as Entity[]
}

export async function getAssets(pr: Project): Promise<AssetRow[]> {
  return parseCsv(await readText(pr.P.manifest)) as unknown as AssetRow[]
}

export async function getDecisions(pr: Project): Promise<ReviewDecision[]> {
  return foldReopened(await readJsonl<ReviewDecision>(pr.P.reviewLog))
}

export async function getFilings(pr: Project): Promise<Filing[]> {
  return readJsonl<Filing>(pr.P.filings)
}

/**
 * Every live entity with the files behind each of its variants, for the
 * reference picker. Highest take wins per variant, as in resolveRefToken.
 */
export async function getCatalog(pr: Project): Promise<CatalogEntity[]> {
  const [entities, assets] = await Promise.all([getEntities(pr), getAssets(pr)])
  return entities
    .filter((e) => e.status !== 'RETIRED')
    .map((e) => {
      const best = new Map<string, AssetRow>()
      for (const a of assets) {
        if (a.entity_id !== e.id) continue
        const prev = best.get(a.variant)
        if (!prev || a.take > prev.take) best.set(a.variant, a)
      }
      return {
        id: e.id,
        shortId: e.short_id,
        kind: e.kind,
        slug: e.slug,
        name: e.name,
        canonical: e.canonical_variant,
        variants: [...best.values()]
          .sort((a, b) => a.variant.localeCompare(b.variant))
          .map((a) => ({ variant: a.variant, path: `${a.folder}/${a.filename}` })),
      }
    })
    .sort((a, b) => a.id.localeCompare(b.id))
}

/** Every request in JOB_REQUESTS.jsonl, oldest first (who approved a batch, who asked to regenerate). */
export async function getJobRequests(pr: Project): Promise<JobRequest[]> {
  return readJsonl<JobRequest>(pr.P.jobRequests)
}

export async function getQueue(pr: Project): Promise<QueueItem[]> {
  return readJsonl<QueueItem>(pr.P.queue)
}

/** Last write wins: a learning can be re-decided, so fold by id. */
export async function getLearnings(pr: Project): Promise<Learning[]> {
  const all = await readJsonl<Learning>(pr.P.learnings)
  const byId = new Map<string, Learning>()
  for (const l of all) byId.set(l.id, l)
  return [...byId.values()].sort((a, b) => a.id.localeCompare(b.id))
}

/**
 * Every downloaded candidate in _staging, with its decision if it has one.
 * A batch without a sidecar is skipped rather than guessed at — an unlabelled
 * image has no target entity and cannot be promoted safely.
 */
export async function getCandidates(pr: Project): Promise<Candidate[]> {
  const [decisions, state] = await Promise.all([getDecisions(pr), getWorkerState(pr)])
  // A decision the worker could not apply (a bad upload, say) hands the
  // candidate back for review rather than stranding it in _staging.
  const failed = (state?.failedDecisions ?? {}) as Record<string, string>
  const byCandidate = new Map<string, ReviewDecision>()
  const failedFor = new Map<string, { id: string; reason: string }>()
  for (const d of decisions) {
    if (failed[d.id]) {
      byCandidate.delete(d.candidate)
      failedFor.set(d.candidate, { id: d.id, reason: failed[d.id] })
    } else {
      byCandidate.set(d.candidate, d)
      failedFor.delete(d.candidate)
    }
  }

  let batches: string[]
  try {
    batches = (await fs.readdir(pr.P.staging, { withFileTypes: true }))
      .filter((e) => e.isDirectory())
      .map((e) => e.name)
  } catch { return [] }

  // Every batch at once: there is one folder per job ever run, and this runs on
  // every render of every page (the Review badge).
  const perBatch = await Promise.all(batches.map(async (batch): Promise<Candidate[]> => {
    const dir = path.join(pr.P.staging, batch)
    let sidecar: StagingSidecar
    try {
      sidecar = JSON.parse(await readText(path.join(dir, 'job.json')))
    } catch { return [] }
    // A reference-studio try is decided in the studio, not on Review (lib/studio.ts).
    if ((sidecar as { studio?: unknown }).studio) return []

    const found = await Promise.all((sidecar.candidates ?? []).map(async (c): Promise<Candidate | null> => {
      const rel = `09_OUTPUT/_staging/${batch}/${c.file}`
      try { await fs.access(path.join(dir, c.file)) } catch { return null }
      return {
        hfJobId: sidecar.hfJobId,
        take: c.take,
        path: rel,
        resultUrl: c.resultUrl,
        sidecar,
        decided: byCandidate.get(rel) ?? null,
        failedDecision: failedFor.get(rel) ?? null,
      }
    }))
    return found.filter((c): c is Candidate => c !== null)
  }))
  const out = perBatch.flat()
  out.sort((a, b) => (a.sidecar.createdAt < b.sidecar.createdAt ? 1 : -1))
  return out
}

export async function getPending(pr: Project): Promise<Candidate[]> {
  return (await getCandidates(pr)).filter((c) => !c.decided)
}

/**
 * Resolve an @-token to a project-relative path. Mirrors resolveRef in the
 * worker and Resolve-ShmRef in PowerShell.
 */
export async function resolveRefToken(pr: Project, token: string): Promise<string | null> {
  const t = String(token ?? '').trim().replace(/^@/, '')
  if (!t) return null
  const [ref, variantIn, takeIn] = t.split('/')
  const [entities, assets] = await Promise.all([getEntities(pr), getAssets(pr)])
  const ent = entities.find((e) => e.id === ref || e.short_id === ref)
  if (!ent) return null
  const variant = (variantIn || ent.canonical_variant || '').toUpperCase()
  if (!variant) return null
  let rows = assets.filter((a) => a.entity_id === ent.id && a.variant === variant)
  if (takeIn) rows = rows.filter((a) => a.take === takeIn.toUpperCase())
  if (rows.length === 0) return null
  const row = [...rows].sort((a, b) => b.take.localeCompare(a.take))[0]
  return `${row.folder}/${row.filename}`
}

/**
 * Resolve many tokens against one read of the registries, the way the worker
 * will when it runs them: the file has to be on disk, not just in the manifest.
 * A token that fails says why, and when its entity still has a current look
 * that one is offered, so a reference to an archived look can be put right in
 * one click instead of silently refusing the whole request.
 */
export async function referenceResolver(pr: Project): Promise<(token: string) => Promise<ResolvedReference>> {
  const [entities, assets] = await Promise.all([getEntities(pr), getAssets(pr)])
  const onDisk = async (rel: string) => {
    try { await fs.access(path.join(pr.P.root, rel)); return true } catch { return false }
  }
  const lookup = (ent: Entity, variant: string, take?: string) => {
    let rows = assets.filter((a) => a.entity_id === ent.id && a.variant === variant)
    if (take) rows = rows.filter((a) => a.take === take)
    const row = [...rows].sort((a, b) => b.take.localeCompare(a.take))[0]
    return row ? `${row.folder}/${row.filename}` : null
  }
  return async (raw: string) => {
    const token = String(raw ?? '').trim()
    const [ref, variantIn, takeIn] = token.replace(/^@/, '').split('/')
    const ent = entities.find((e) => e.id === ref || e.short_id === ref)
    if (!ent) return { token, path: null, stale: 'not in the index' }
    const variant = (variantIn || ent.canonical_variant || '').toUpperCase()
    const found = variant ? lookup(ent, variant, takeIn?.toUpperCase()) : null
    if (found && (await onDisk(found))) return { token, path: found }

    const stale = !variant
      ? `${ent.short_id} has no current look`
      : found
        ? 'the file is missing on disk'
        : `${ent.short_id} ${variant}${takeIn ? `/${takeIn.toUpperCase()}` : ''} is no longer in the index (archived or moved)`
    const canon = (ent.canonical_variant || '').toUpperCase()
    const canonPath = canon ? lookup(ent, canon) : null
    const suggest = canonPath && canon !== variant && ent.status !== 'RETIRED' && (await onDisk(canonPath))
      ? { token: `@${ent.short_id}/${canon}`, path: canonPath }
      : undefined
    return { token, path: null, stale, ...(suggest && { suggest }) }
  }
}

/**
 * The image the reviewer should compare against.
 *
 * For an entity target that is its canonical plate. For a SHOT target there is
 * no entity, so fall back to the first reference the shot was generated from —
 * which is what the reviewer actually needs to check continuity against.
 */
export async function getReferenceFor(
  pr: Project,
  entityId: string,
  variant?: string,
  fallbackRefs?: string[],
): Promise<string | null> {
  const [entities, assets] = await Promise.all([getEntities(pr), getAssets(pr)])
  const ent = entities.find((e) => e.id === entityId || e.short_id === entityId)
  if (ent) {
    const want = variant || ent.canonical_variant
    const rows = assets.filter((a) => a.entity_id === ent.id)
    const hit = rows.find((a) => a.variant === want) ?? rows[0]
    if (hit) return `${hit.folder}/${hit.filename}`
  }
  for (const token of fallbackRefs ?? []) {
    const p = await resolveRefToken(pr, token)
    if (p) return p
  }
  return null
}

/**
 * The jobs the worker is generating right now -- several run at once -- from
 * worker.now (rewritten as each starts and ends, removed when a worker starts),
 * leaving out any the worker has since recorded as processed. Read from the
 * GENERATE lines of its log when worker.now is torn or missing.
 */
export async function getGeneratingJobIds(pr: Project, processed: Set<string>): Promise<Set<string>> {
  const out = new Set<string>()
  const now = await readText(pr.P.workerNow)
  if (now.trim()) {
    try {
      const n = JSON.parse(now) as { jobId?: string | null; jobs?: { jobId: string }[] }
      // A worker from before several ran at once writes only jobId.
      for (const id of n.jobs ? n.jobs.map((j) => j.jobId) : [n.jobId]) if (id && !processed.has(id)) out.add(id)
      return out
    } catch { /* torn write: read the log instead */ }
  }
  const lines = (await readTail(pr.P.workerLog)).trimEnd().split('\n').slice(-400)
  for (let i = lines.length - 1; i >= 0; i--) {
    if (/\sworker started /.test(lines[i])) break // restarted since: nothing earlier is in flight
    const m = lines[i].match(/\s(?:GENERATE|ADOPT) (J-\S+)/)
    if (m && !processed.has(m[1])) out.add(m[1])
  }
  return out
}

/** One job generating now, for places that name a single one. Null when none. */
export async function getGeneratingJobId(pr: Project, processed: Set<string>): Promise<string | null> {
  return [...(await getGeneratingJobIds(pr, processed))][0] ?? null
}

/**
 * Every machine's worker state, merged (lib/worker-state.ts): the legacy state.json
 * and each state.<machine>.json. The legacy spentCredits is left out once a machine
 * file exists, since machine files start as a copy of it. spentCredits is only a
 * lifetime figure for display (the ceiling reads the ledgers), so two machines that
 * both started from the legacy file overstating it is harmless.
 */
export async function getWorkerState(pr: Project): Promise<Record<string, unknown> | null> {
  const dir = path.dirname(pr.P.workerState)
  const names = (await fs.readdir(dir).catch(() => [] as string[])).filter((n) => STATE_FILE_RX.test(n)).sort()
  const states: Record<string, unknown>[] = []
  for (const name of names) {
    const t = await readText(path.join(dir, name))
    if (!t.trim()) continue
    try {
      const s = JSON.parse(t) as Record<string, unknown>
      // A machine file starts as a copy of the legacy one: keep the legacy lists, not its spend twice.
      if (name === 'state.json' && names.length > 1) delete s.spentCredits
      states.push(s)
    } catch { /* a torn or foreign file */ }
  }
  return mergeStates(states)
}

/** Queued jobs the worker has not finished. Its processedJobs is the truth, not what sits in _staging. */
export async function getWaitingJobs(pr: Project): Promise<QueueItem[]> {
  const [queue, state] = await Promise.all([getQueue(pr), getWorkerState(pr)])
  const processed = new Set((state?.processedJobs ?? []) as string[])
  return queue.filter((q) => !processed.has(q.jobId))
}

// ---------------------------------------------------------------- review context

interface QueueJob {
  jobId: string
  parentJobId?: string | null
  attempt?: number
  stage?: 'draft' | 'final' | null
  label?: string | null
  model?: string
  params?: Record<string, unknown>
  refs?: string[]
  prompt?: string
  basePrompt?: string
  target?: string
  enqueuedAt?: string
  variant?: string
  revisionNotes?: string[]
  upscale?: QueueItem['upscale']
  uploaded?: QueueItem['uploaded']
}

async function exists(pr: Project, rel: string): Promise<boolean> {
  try { await fs.access(path.join(pr.P.root, rel)); return true } catch { return false }
}

/**
 * Where the worker put a decided candidate's file. `filed` is the Decided page's answer (read from the
 * worker log, and followed through a renamed episode folder): it is tried before the decision's own
 * candidate path, which for an accepted final is the _staging copy the worker deleted when filing.
 */
async function locateDecided(
  pr: Project,
  d: ReviewDecision,
  stage: string | null | undefined,
  filed?: string | null,
): Promise<string | null> {
  const base = path.basename(d.candidate)
  const guesses =
    d.verdict === 'denied'
      ? [`09_OUTPUT/_rejected/${d.hfJobId}/${base}`]
      : d.verdict === 'discarded'
        ? [`09_OUTPUT/_discarded/${d.hfJobId}/${base}`]
      : stage === 'draft'
        ? [`09_OUTPUT/_drafts/${d.hfJobId}/${base}`]
        : []
  for (const g of [...guesses, ...(filed ? [filed] : []), d.candidate]) if (await exists(pr, g)) return g
  return null
}

const titleCase = (s: string) =>
  s.toLowerCase().replace(/(^|[\s\-/])([\p{L}])/gu, (_, a: string, b: string) => a + b.toUpperCase())

/** "SHOT 1 — CONVERGENCE — 0:00–0:07" headings, as readable beats. */
function beatsOf(prompt: string): string[] {
  return [...String(prompt ?? '').matchAll(/SHOT \d+ — ([^—\n]+?) —/g)].map((m) => titleCase(m[1].trim()))
}

/**
 * Title, shot beats, earlier attempts and credit estimates for each candidate.
 * Everything is derived from files the worker already writes: the queue links
 * each revision to its parent, the review log says what happened to it, and
 * the ledger records what each generation cost.
 */
/** worker/config.json, as the worker reads it. Empty when it cannot be read; estimates just go missing. */
export async function getWorkerConfig(): Promise<Record<string, unknown>> {
  try { return JSON.parse(await readText(path.join(process.cwd(), 'worker', 'config.json'))) } catch { return {} }
}

/** Defined in batch-rules so the browser can price a quality without reading the disk. */
export { priceKey }

/** The provider this machine's switch is on: what the next click generates through. */
export { panelProvider }

/**
 * Last real price per priceKey, from the generated jobs in every project's
 * ledger. Prices belong to the Higgsfield account, not to a project, so a new
 * project shows estimates from its first batch. One table per provider, so a
 * credit price is never offered as a dollar estimate or the reverse; without an
 * argument it is the one an estimate for the next click needs.
 */
export async function getPriceTable(provider: Provider = panelProvider()): Promise<Map<string, Amount>> {
  const rows: { at: string; key: string; amount: Amount }[] = []
  for (const project of await listProjects()) {
    const [queue, ledgerText] = await Promise.all([readJsonl<QueueJob>(project.P.queue), readText(project.P.ledger)])
    const jobs = new Map(queue.map((j) => [j.jobId, j]))
    for (const row of parseLedger(ledgerText).rows) {
      const amount = amountOf(row)
      const job = jobs.get(row.job_id)
      if (row.state === 'GENERATED' && amount && job) {
        rows.push({ at: String(row.ingested ?? ''), key: priceKey(job.model, job.params), amount })
      }
    }
  }
  // The latest price for a key wins whichever project paid it.
  return foldPrices(rows, provider)
}

export async function getReviewContexts(
  pr: Project,
  candidates: Candidate[],
  /**
   * decision id -> where that take is now. An accepted final is moved out of staging into its
   * episode's shots folder, so the staging path in the decision no longer holds it; the Decided
   * page knows where it went. Without this, an attempt that was accepted and then regenerated
   * (a 1080p with a small flaw, say) would read "video not on disk" in the history.
   */
  decidedFiles?: Map<string, string | null>,
  /** Resolves a reference token against the index, to build what "Continue from here" starts from. */
  resolve?: (token: string) => Promise<ResolvedReference>,
): Promise<Map<string, ReviewContext>> {
  const [queue, decisions, state, prices, cfg, moves] = await Promise.all([
    readJsonl<QueueJob>(pr.P.queue),
    getDecisions(pr),
    getWorkerState(pr),
    getPriceTable(),
    getWorkerConfig(),
    getShotMoves(pr),
  ])
  const provider = panelProvider()
  const failed = (state?.failedDecisions ?? {}) as Record<string, string>
  // Where each draft's own 1080p stands: a job made by Accept or by Send to 1080p, or the request still waiting for the worker.
  const processedJobs = new Set((state?.processedJobs ?? []) as string[])
  const processedRequests = new Set((state?.processedRequests ?? []) as string[])
  const generatingJobs = await getGeneratingJobIds(pr, processedJobs)
  const finalizeRequests = (await readJsonl<{ id: string; type?: string; jobId?: string; resolution?: string }>(pr.P.jobRequests)).filter((r) => r?.type === 'finalize')
  // Jobs that ended without a take (every machine's state, merged), and why.
  const failedJobs = Object.fromEntries(
    Object.entries((state?.failedJobs ?? {}) as Record<string, { reason?: string }>).map(([id, f]) => [id, f?.reason ?? '']),
  )
  const jobs = new Map(queue.map((j) => [j.jobId, j]))
  const finalsOf = (jobId: string): FinalOf[] => {
    const made = (queue as (QueueJob & { stage?: string; enqueuedAt?: string })[])
      .filter((q) => q.parentJobId === jobId && q.stage === 'final' && !q.upscale)
      .sort((a, b) => String(a.enqueuedAt ?? '').localeCompare(String(b.enqueuedAt ?? '')))
      .map((f, i): FinalOf => ({
        jobId: f.jobId, version: i + 1,
        ...(typeof f.params?.resolution === 'string' && { resolution: f.params.resolution }),
        state: generatingJobs.has(f.jobId) ? 'generating' : !processedJobs.has(f.jobId) ? 'queued' : failedJobs[f.jobId] !== undefined ? 'failed' : 'done',
      }))
    const asked = finalizeRequests.filter((r) => r.jobId === jobId && !processedRequests.has(r.id))
    return [...made, ...asked.map((r, i): FinalOf => ({ jobId: null, version: made.length + i + 1, state: 'requested', ...(r.resolution && { resolution: r.resolution }) }))]
  }
  /** An attempt's staging record: a waiting take's is in hand, a decided one's job.json never left _staging. */
  const sidecarOf = async (jobId: string, hfJobId?: string | null): Promise<StagingSidecar | null> => {
    const waiting = candidates.find((x) => x.sidecar.jobId === jobId)
    if (waiting) return waiting.sidecar
    if (!hfJobId) return null
    try { return JSON.parse(await fs.readFile(path.join(pr.P.staging, path.basename(hfJobId), 'job.json'), 'utf8')) as StagingSidecar } catch { return null }
  }
  const standing = decisions.filter((d) => !failed[d.id])
  const decisionById = new Map(standing.map((d) => [d.id, d]))

  const out = new Map<string, ReviewContext>()
  for (const c of candidates) {
    const s = c.sidecar
    const label = s.label ?? jobs.get(s.jobId)?.label ?? null
    const entryFor = async (u: GatheredAttempt): Promise<AttemptEntry> => {
      const job = jobs.get(u.jobId)
      const d = decisionById.get(u.decisionId)
      const effectivePrompt = job ? withRevisionNotes(job.basePrompt ?? job.prompt ?? '', job.revisionNotes) : ''
      const source: RegenerateSource | null = job && resolve && !job.upscale && !job.uploaded
        ? {
            // The prompt with its notes written in, so what the panel starts from is what the attempt was told.
            // The notes are not listed again: they are in the text, and a changed prompt drops them (job-requests.mjs).
            prompt: effectivePrompt,
            refs: await Promise.all([...new Set(job.refs ?? [])].map(resolve)),
            model: job.model ?? s.model,
            stage: job.stage ?? null,
            variant: job.variant || 'V01',
            params: (job.params ?? {}) as RegenerateSource['params'],
            revisionNotes: [],
            jobId: u.jobId,
            attempt: job.attempt ?? 1,
            sentPrompt: job.prompt ?? '',
          }
        : null
      return {
        jobId: u.jobId,
        key: u.key,
        failed: u.failed,
        failReason: u.reason,
        decisionId: u.decisionId,
        from: null,
        source,
        attempt: job?.attempt ?? 1,
        stage: job?.stage ?? null,
        verdict: d?.verdict ?? null,
        notes: d ? (d.notesEn || d.notes || '') : '',
        tags: d?.tags ?? [],
        decidedAt: d?.ts ?? null,
        // A decided take is wherever the worker filed it; one still waiting is in _staging.
        video: d ? ((await locateDecided(pr, d, job?.stage, decidedFiles?.get(d.id))) ?? null) : u.waiting,
        refs: job?.refs ?? [],
        number: u.number,
        effectivePrompt,
        finals: finalsOf(u.jobId),
        // The queue record is enough: the worker falls back to it when the staging record is gone.
        canFinalize: !u.failed && job?.stage === 'draft',
        finalizeCost: job ? (prices.get(priceKey(job.model, { ...job.params, resolution: cfg.videoFinalResolution })) ?? null) : null,
        provider: recordProvider(job as { provider?: string } | undefined),
        draftInfo: draftInfo(job?.stage === 'draft' ? await sidecarOf(u.jobId, d?.hfJobId) : null),
      }
    }

    // Every attempt at this plan, not only this take's ancestors (lib/attempts.ts says which, and how they are numbered):
    // a link can be missing (a take made on another machine, a retry, a regenerate from the Decided page),
    // and an attempt that is simply absent from this list is worse than one listed out of order.
    const { attempts, number: attemptNumber } = gatherAttempts({
      current: {
        jobId: s.jobId, hfJobId: c.hfJobId, path: c.path, target: s.target, label,
        parentJobId: s.parentJobId, attempt: s.attempt ?? 1, at: s.createdAt ?? '',
      },
      queue,
      decisions: standing,
      waiting: candidates
        .filter((x) => x !== c)
        .map((x) => ({ path: x.path, jobId: x.sidecar.jobId, hfJobId: x.hfJobId, at: x.sidecar.createdAt ?? '' })),
      failed: failedJobs,
      moves,
      code: pr.code,
    })
    const entries = await Promise.all(attempts.map(entryFor))
    const history = entries.filter((_, i) => !attempts[i].later)
    const later = entries.filter((_, i) => attempts[i].later)
    // Which attempt each one was continued from. An ordinary next attempt follows the one before it and says nothing;
    // one made with "Continue from here" on an earlier attempt is a branch, and says which.
    const line = [...history, { jobId: s.jobId, number: attemptNumber }, ...later].filter((e) => e.number > 0)
    const branchOf = (jobId: string, number: number) => {
      const before = line[line.findIndex((e) => e.number === number) - 1]
      // Another result of the same job is not a branch.
      if (!before || before.jobId === jobId) return null
      const parentNumbers = line.filter((e) => e.jobId === (jobs.get(jobId)?.parentJobId ?? '')).map((e) => e.number)
      return parentNumbers.length > 0 && !parentNumbers.includes(before.number) ? parentNumbers[parentNumbers.length - 1] : null
    }
    for (const h of [...history, ...later]) h.from = h.number > 0 ? branchOf(h.jobId, h.number) : null
    const attemptFrom = branchOf(s.jobId, attemptNumber)

    const m = String(s.target ?? '').match(idRx(pr.code).shotParts)
    const finalParams = { ...s.params, resolution: cfg.videoFinalResolution }
    const draftParams = { ...s.params, resolution: cfg.videoDraftResolution }
    out.set(c.path, {
      label,
      episode: m?.[1] ?? null,
      scene: m?.[2] ?? null,
      shot: m?.[3] ?? null,
      beats: beatsOf((s as StagingSidecar & { basePrompt?: string }).basePrompt ?? s.prompt),
      history,
      later,
      effectivePrompt: withRevisionNotes((s as StagingSidecar & { basePrompt?: string }).basePrompt ?? s.prompt, s.revisionNotes),
      attemptNumber,
      latest: latestMade(line, (id) => (id === s.jobId ? s : jobs.get(id))),
      attemptFrom,
      ownFinals: finalsOf(s.jobId),
      canFinalize: s.stage === 'draft',
      finals: [...history, { number: attemptNumber, finals: finalsOf(s.jobId) }, ...later]
        .flatMap((e) => e.finals.map((f) => ({ number: e.number, jobId: f.jobId, state: f.state, version: f.version }))),
      cost: {
        // What the take cost is only an estimate for the next one while the switch is on the same provider.
        regenerate: (recordProvider(s) === provider ? amountOf(s) : null) ?? prices.get(priceKey(s.model, s.params)) ?? null,
        final: s.stage === 'draft' ? (prices.get(priceKey(s.model, finalParams)) ?? null) : null,
        draft: s.stage === 'final' ? (prices.get(priceKey(s.model, draftParams)) ?? null) : null,
      },
    })
  }
  return out
}


/** Where every upscale asked for on Review stands, by take (lib/upscale.ts). */
export async function getUpscales(pr: Project): Promise<Map<string, UpscaleView[]>> {
  const [requests, results, queue, state] = await Promise.all([
    getJobRequests(pr), readJsonl<JobRequestEvent>(pr.P.jobRequestResults), getQueue(pr), getWorkerState(pr),
  ])
  const processed = new Set((state?.processedJobs ?? []) as string[])
  return foldUpscales({
    requests, results, queue, processed, generating: await getGeneratingJobIds(pr, processed),
    failed: (state?.failedJobs ?? {}) as Record<string, { reason?: string }>,
    held: (state?.held ?? {}) as Record<string, { reason?: string }>,
  })
}

// ---------------------------------------------------------------- prompts page

/**
 * Every shot id in use, for the Shot picker's suggestions and the next-free-scene
 * preview. The same list the worker counts when it numbers a scene (usedShotIds in
 * worker/lib/project.mjs): queued targets, shot files on disk, where footage was
 * moved to, and shots taken out into _archive.
 */
export async function getKnownShots(pr: Project): Promise<string[]> {
  const rx = idRx(pr.code)
  const queue = await readJsonl<QueueItem>(pr.P.queue)
  const ids = queue.map((q) => String(q.target ?? ''))
  for (const m of await readJsonl<ShotMove>(pr.P.shotMoves)) ids.push(String(m?.from ?? ''), String(m?.to ?? ''))
  for (const a of await readJsonl<{ kind?: string; shot?: string }>(path.join(pr.P.archive, 'index.jsonl'))) {
    if (a?.kind === 'shot') ids.push(String(a.shot ?? ''))
  }
  const root = path.join(pr.P.root, '07_EPISODES')
  const eps = await fs.readdir(root, { withFileTypes: true }).catch(() => [])
  for (const ep of eps.filter((e) => e.isDirectory())) {
    const files = await fs.readdir(path.join(root, ep.name, 'shots')).catch(() => [] as string[])
    ids.push(...files.map((f) => f.match(rx.shotFileStart)?.[0] ?? ''))
  }
  return [...new Set(ids.filter((t) => rx.episodePrefix.test(t)))].sort()
}

/**
 * Footage that changed episode, folded into lookups.
 *
 * QUEUE.jsonl and REVIEW_LOG.jsonl are append-only history and keep the shot id
 * a job was made under, which is right -- that is what happened. This is how a
 * page reads that id forward to where the take is now. A shot moved twice is
 * chased to the end, so the oldest id still resolves.
 */
export async function getShotMoves(pr: Project): Promise<ShotMoves> {
  const records = await readJsonl<ShotMove>(pr.P.shotMoves)
  const shot: Record<string, string> = {}
  const file: Record<string, string> = {}
  const folder: Record<string, string> = {}
  /** Point `from` at `to`, and bring anything already pointing at `from` along with it. */
  const follow = (map: Record<string, string>, from: string, to: string) => {
    for (const [k, v] of Object.entries(map)) if (v === from) map[k] = to
    map[from] = to
  }
  const dirOf = new Map<string, string>()
  for (const r of records) {
    if (!r?.from || !r?.to) continue
    follow(shot, r.from, r.to)
    for (const f of r.files ?? []) if (f?.from && f?.to) follow(file, f.from, f.to)
    const landed = r.files?.[0]?.to
    if (landed?.includes('/')) dirOf.set(r.to, landed.slice(0, landed.lastIndexOf('/')))
  }
  for (const [from, to] of Object.entries(shot)) {
    const dir = dirOf.get(to)
    if (dir) folder[from] = dir
  }
  return { shot, file, folder }
}

/**
 * Moves the panel has asked for and the worker has not applied yet, and the
 * ones it refused.
 *
 * Without this a card keeps showing the episode it is leaving, so the same
 * shot gets asked for twice and the second request fails with "has no footage
 * filed" long after the reviewer has stopped looking. `failed` is only recent
 * refusals: an old one is history, not something to act on.
 */
export async function getShotMoveRequests(pr: Project): Promise<ShotMoveRequests> {
  const [ops, results, state] = await Promise.all([
    readJsonl<IndexOp>(pr.P.indexOps),
    readJsonl<IndexOpResult>(pr.P.indexOpResults),
    getWorkerState(pr),
  ])
  const processed = new Set((state?.processedOps ?? []) as string[])
  const moves = ops.filter((o) => o.type === 'move-shot')

  const pending: Record<string, string> = {}
  for (const op of moves) {
    if (processed.has(op.id)) continue
    const episode = String(op.episode ?? '')
    for (const shot of (op.shots ?? []) as string[]) pending[String(shot)] = episode
  }

  const byId = new Map(moves.map((o) => [o.id, o]))
  const cutoff = Date.now() - RECENT_FAILURE_MS
  const failed = results
    .filter((r) => !r.ok && byId.has(r.opId) && new Date(r.ts).getTime() > cutoff)
    .slice(-5)
    .map((r) => ({
      opId: r.opId,
      episode: String(byId.get(r.opId)!.episode ?? ''),
      shots: ((byId.get(r.opId)!.shots ?? []) as string[]).map(String),
      reason: r.reason ?? 'The worker did not say why.',
      ts: r.ts,
    }))

  return { pending, failed }
}

/**
 * The project's episodes, in order, with how much footage each already holds.
 *
 * Two sources for the LIST, because an episode exists before its folder does:
 * every folder under 07_EPISODES (the worker makes one when it files that
 * episode's first accepted take, matching it by its CODE-EPnnn prefix), plus
 * every episode a queued job has ever targeted. Ever, on purpose: an episode
 * whose footage has all moved away keeps its number, and the next free number
 * counts it, because numbers are never handed out twice (docs/INDEXING.md
 * section 9). The last entry is always that next free number, so the Prompts
 * page can start an episode without anything being written anywhere -- the
 * number only becomes real when a job is approved against it.
 *
 * The COUNT is a different question: how much footage is in this episode now.
 * QUEUE.jsonl keeps the shot id a job was made under for ever, which is the
 * right record of what happened but means a shot that has changed episode is
 * named in both -- so it was counted in both, and an episode a shot had left
 * still said it held it. The count reads every id forward through
 * SHOT_MOVES.jsonl first (getShotMoves), so each piece of footage is counted
 * once, where it is.
 */
export async function getEpisodes(pr: Project): Promise<EpisodeInfo[]> {
  const [shots, moves] = await Promise.all([getKnownShots(pr), getShotMoves(pr)])
  const { episodes, counts } = foldEpisodeShots(shots, pr.code, moves.shot)
  const found = new Map<string, EpisodeInfo>()
  const dirs = await fs.readdir(path.join(pr.P.root, '07_EPISODES'), { withFileTypes: true }).catch(() => [])
  for (const d of dirs) {
    if (!d.isDirectory()) continue
    const parsed = parseEpisodeDir(d.name, pr.code)
    if (parsed) found.set(parsed.id, { id: parsed.id, dir: d.name, title: parsed.title, shots: 0 })
  }
  for (const id of episodes) if (!found.has(id)) found.set(id, { id, dir: null, title: '', shots: 0 })
  for (const ep of found.values()) ep.shots = counts.get(ep.id) ?? 0
  const list = [...found.values()].sort((a, b) => a.id.localeCompare(b.id))
  const next = nextEpisodeId(list.map((e) => e.id))
  return [...list, { id: next, dir: null, title: '', shots: 0 }]
}

/**
 * Reference tokens of the latest queued jobs, newest first. The Prompts page offers
 * them as "recent". Only index references (@CHR-001/V02): a reference-studio try
 * uses working files (studio:..., staged:...) that no prompt row can point at, so
 * studio jobs are left out and do not push real references out of the window.
 */
export async function getRecentRefs(pr: Project, jobs = 12): Promise<string[]> {
  const queue = (await readJsonl<QueueItem & { studio?: unknown }>(pr.P.queue)).filter((q) => !q.studio)
  return queue.slice(-jobs).reverse().flatMap((q) => (q.refs ?? []).filter((t) => String(t).startsWith('@')))
}

/**
 * Every submitted batch as the Prompts page shows it: requests folded with the
 * worker's events, newest first. Mirrors foldBatch in worker/lib/job-requests.mjs.
 */
export async function getBatches(pr: Project): Promise<BatchView[]> {
  const [requests, events, state] = await Promise.all([
    readJsonl<JobRequest>(pr.P.jobRequests),
    readJsonl<JobRequestEvent>(pr.P.jobRequestResults),
    getWorkerState(pr),
  ])
  const processed = new Set((state?.processedRequests ?? []) as string[])
  const out: BatchView[] = []

  for (const req of requests) {
    if (req.type !== 'batch.submit') continue
    const mine = events.filter((e) => e.batchId === req.batchId)
    let status: BatchStatus = 'received'
    let message: string | null = null
    let ceilingNote: string | null = null
    // The submission's own provider prices it and runs it, whatever the switch says now.
    const provider = recordProvider(req)
    const totalOf = (e: { total?: number | null; totalUsd?: number | null }) => amountOf({ provider, total: e.total, totalUsd: e.totalUsd })
    let total: Amount | null = null
    let unpriced = 0
    const prices = new Map<string, Amount | null>()
    const priceErrors = new Map<string, string>()
    const verdicts = new Map<string, { ok: boolean; reason?: string; target: string; jobId: string }>()
    const assigned = new Map<string, string>()
    // Per row as well: every NEXT/EP001 row of a batch shares the proposal but gets its own scene.
    const assignedByKey = new Map<string, string>()
    let validatedNew: { key: string; kind: string; slug: string }[] = []

    // Mirrors foldBatch in worker/lib/job-requests.mjs: an ended batch is not reopened by
    // a late event, and a problem is cleared once the batch gets past it.
    const ended = () => status === 'queued' || status === 'discarded' || status === 'rejected'
    for (const e of mine) {
      switch (e.event) {
        case 'validated':
          if (ended()) break
          status = 'validated'
          for (const j of e.jobs) verdicts.set(j.key, j)
          validatedNew = e.newEntities
          break
        case 'price':
          prices.set(e.key, amountOf({ provider, usd: e.usd, credits: e.credits }))
          if (!prices.get(e.key) && e.reason) priceErrors.set(e.key, e.reason)
          else priceErrors.delete(e.key)
          if (status === 'validated') status = 'pricing'
          break
        case 'priced':
          if (ended()) break
          status = 'priced'; total = totalOf(e); unpriced = e.unpriced; message = null
          break
        case 'queued':
          status = 'queued'; total = totalOf(e) ?? total; ceilingNote = e.ceilingNote ?? null; message = null
          for (const a of e.assigned) {
            assigned.set(a.proposal, a.id)
            if (a.key) assignedByKey.set(a.key, a.id)
          }
          break
        case 'discarded': if (status !== 'queued') status = 'discarded'; break
        case 'rejected':
          if ((e as { scope?: string }).scope === 'batch') { status = 'rejected'; message = e.reason } else if (!ended()) message = e.reason
          break
        case 'error': if (!ended()) message = e.reason; break
      }
    }
    const pending = requests
      .filter((r) => (r.type === 'batch.approve' || r.type === 'batch.discard') && r.batchId === req.batchId && !processed.has(r.id))
      .map((r) => r.id)
    if (!processed.has(req.id)) pending.unshift(req.id)
    if (status === 'priced' && requests.some((r) => r.type === 'batch.approve' && r.batchId === req.batchId && !processed.has(r.id))) status = 'approving'

    out.push({
      batchId: req.batchId,
      name: req.name,
      submittedAt: req.ts,
      status,
      provider,
      total,
      unpriced,
      message,
      ceilingNote,
      pending,
      newEntities: validatedNew.map((n) => ({ ...n, assigned: assigned.get(`NEW/${n.kind}/${n.slug}`) ?? null })),
      jobs: req.jobs.map((j) => {
        const v = verdicts.get(j.key)
        const model = j.model || String(req.defaults?.model ?? '')
        return {
          key: j.key,
          label: j.label,
          target: j.target,
          assignedId: assignedByKey.get(j.key) ?? assigned.get(j.target) ?? null,
          jobId: v?.jobId || null,
          model,
          stage: j.stage ?? (isVideoModel(model, provider) && hasDraft(model, provider) ? req.defaults?.stage ?? 'draft' : null),
          ok: v ? v.ok : true,
          reason: v?.reason ?? null,
          cost: prices.get(j.key) ?? null,
          priceReason: priceErrors.get(j.key) ?? null,
          prompt: j.prompt,
        }
      }),
    })
  }
  return out.reverse()
}

/** Regenerate requests and what became of them, keyed by the accepted job they re-run. */
export async function getRegenerations(pr: Project): Promise<Map<string, RegenerationView[]>> {
  const [requests, events, state] = await Promise.all([
    readJsonl<JobRequest>(pr.P.jobRequests),
    readJsonl<JobRequestEvent>(pr.P.jobRequestResults),
    getWorkerState(pr),
  ])
  const processed = new Set((state?.processedRequests ?? []) as string[])
  const out = new Map<string, RegenerationView[]>()
  for (const r of requests) {
    if (r.type !== 'regenerate') continue
    const ev = events.filter((e) => e.reqId === r.id)
    const queued = ev.find((e) => e.event === 'queued')
    const rejected = ev.find((e) => e.event === 'rejected')
    // A request the worker keeps retrying (a locked file, say) says why while it waits.
    const retrying = [...ev].reverse().find((e) => e.event === 'error')
    const state = queued ? 'queued' : rejected && processed.has(r.id) ? 'rejected' : 'waiting'
    const view: RegenerationView = {
      reqId: r.id,
      ts: r.ts,
      note: r.note ?? '',
      sound: typeof r.sound === 'boolean' ? r.sound : null,
      state,
      jobId: queued && queued.event === 'queued' ? queued.jobIds[r.jobId] ?? null : null,
      reason: rejected && rejected.event === 'rejected'
        ? rejected.reason
        : state === 'waiting' && retrying && retrying.event === 'error' ? retrying.reason : null,
    }
    out.set(r.jobId, [...(out.get(r.jobId) ?? []), view])
  }
  return out
}

/**
 * Every prompt ever queued, for the library on the Prompts page. A revision or
 * a 1080p final is the same prompt tried again, so each chain (a job and
 * everything queued after it via parentJobId) is one entry, shown as its
 * latest attempt. Newest first.
 */
export async function getPromptLibrary(pr: Project): Promise<PromptLibraryItem[]> {
  type Row = QueueItem & {
    basePrompt?: string; stage?: 'draft' | 'final' | null; label?: string | null; revisionNotes?: string[]
  }
  const [queue, decisions, state, ledgerText] = await Promise.all([
    readJsonl<Row>(pr.P.queue), getDecisions(pr), getWorkerState(pr), readText(pr.P.ledger),
  ])
  const processed = new Set((state?.processedJobs ?? []) as string[])
  const failedDecisions = (state?.failedDecisions ?? {}) as Record<string, string>
  const failedJobs = (state?.failedJobs ?? {}) as Record<string, { reason: string }>
  const held = (state?.held ?? {}) as Record<string, { reason: string }>
  const generating = await getGeneratingJobIds(pr, processed)
  const ledger = new Map<string, string>()
  for (const row of parseLedger(ledgerText).rows) ledger.set(row.job_id, row.state)
  const verdict = new Map<string, ReviewDecision['verdict']>()
  for (const d of decisions) if (!failedDecisions[d.id]) verdict.set(d.jobId, d.verdict)

  const byId = new Map(queue.map((q) => [q.jobId, q]))
  const rootOf = (q: Row) => {
    let cur = q
    for (let guard = 0; cur.parentJobId && byId.has(cur.parentJobId) && guard < 50; guard++) cur = byId.get(cur.parentJobId)!
    return cur.jobId
  }
  const chains = new Map<string, Row[]>()
  for (const q of queue) {
    // Reference-studio tries live in their studio session, not in the prompt library.
    if (!q?.jobId || (q as { studio?: unknown }).studio || q.upscale || q.uploaded) continue
    const root = rootOf(q)
    chains.set(root, [...(chains.get(root) ?? []), q])
  }

  const out: PromptLibraryItem[] = []
  for (const [rootJobId, jobs] of chains) {
    const sorted = [...jobs].sort((a, b) => String(a.enqueuedAt ?? '').localeCompare(String(b.enqueuedAt ?? '')))
    const last = sorted.at(-1)!
    const v = verdict.get(last.jobId)
    out.push({
      rootJobId,
      jobId: last.jobId,
      label: [...sorted].reverse().find((j) => j.label)?.label ?? null,
      target: last.target,
      attempts: sorted.length,
      enqueuedAt: last.enqueuedAt,
      prompt: last.basePrompt ?? last.prompt,
      refs: last.refs ?? [],
      model: last.model,
      stage: last.stage ?? null,
      variant: last.variant || 'V01',
      params: (last.params ?? {}) as PromptLibraryItem['params'],
      revisionNotes: last.revisionNotes ?? [],
      state: !processed.has(last.jobId)
        ? generating.has(last.jobId) ? 'generating' : 'queued'
        : v ?? (ledger.get(last.jobId) === 'GENERATED' ? 'to-review' : 'failed'),
      // Why it failed (worker.mjs recordFailure), or why a queued one is held.
      note: failedJobs[last.jobId]?.reason ?? (!processed.has(last.jobId) ? held[last.jobId]?.reason ?? null : null),
    })
  }
  return out.sort((a, b) => String(b.enqueuedAt).localeCompare(String(a.enqueuedAt)))
}

// ---------------------------------------------------------------- references library

/** Everything the References page manages, plus what the worker has and has not applied yet. */
export async function getLibrary(pr: Project): Promise<LibraryData> {
  const [entities, assets, ops, results, state, archiveLog, worker, candidates] = await Promise.all([
    getEntities(pr),
    getAssets(pr),
    readJsonl<IndexOp>(pr.P.indexOps),
    readJsonl<IndexOpResult>(pr.P.indexOpResults),
    getWorkerState(pr),
    readJsonl<Record<string, unknown>>(path.join(pr.P.archive, 'index.jsonl')),
    getWorkerStatus(pr),
    getCandidates(pr),
  ])
  const usage = await getLookUsage(pr, entities, state, candidates)

  const library: LibraryEntity[] = entities.map((e) => {
    const byVariant = new Map<string, AssetRow[]>()
    for (const a of assets) {
      if (a.entity_id !== e.id) continue
      byVariant.set(a.variant, [...(byVariant.get(a.variant) ?? []), a])
    }
    const looks = [...byVariant.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([variant, rows]) => {
        const top = [...rows].sort((a, b) => b.take.localeCompare(a.take))[0]
        return {
          variant, takes: rows.length, role: top.role, status: top.status,
          path: `${top.folder}/${top.filename}`, filename: top.filename, source: top.source, added: top.added,
          usedBy: usage.get(`${e.id}|${variant}`) ?? [],
        }
      })
    return {
      id: e.id, shortId: e.short_id, kind: e.kind, number: e.number, slug: e.slug, name: e.name,
      family: e.family, status: e.status, canonical: e.canonical_variant, description: e.description,
      flags: (e.flags || '').split(';').map((f) => f.trim()).filter(Boolean), looks,
    }
  })

  const restored = new Set(archiveLog.filter((x) => x.restored).map((x) => String(x.archiveId)))
  const archived: ArchivedLook[] = []
  for (const x of archiveLog) {
    if (x.restored || restored.has(String(x.archiveId))) continue
    const row = (x.row ?? {}) as Record<string, string>
    try { await fs.access(path.join(pr.P.root, String(x.file))) } catch { continue }
    archived.push({
      archiveId: String(x.archiveId), shortId: String(x.short_id), entityId: String(x.entity_id),
      variant: row.variant ?? '', take: row.take ?? '', role: row.role ?? '', file: String(x.file),
      by: String(x.by ?? ''), ts: String(x.ts ?? ''),
    })
  }

  const processed = new Set((state?.processedOps ?? []) as string[])
  const typeOf = new Map(ops.map((o) => [o.id, o.type]))
  return {
    entities: library,
    archived: archived.reverse(),
    pending: ops.filter((o) => !processed.has(o.id)),
    results: results.slice(-30).reverse().map((r) => ({ ...r, type: typeOf.get(r.opId) })),
    worker,
  }
}

/**
 * Which queued or generating jobs, and which videos waiting for review, use each
 * look, keyed `<entity id>|<variant>`. Mirrors the worker's in-use check
 * (worker/lib/index-ops.mjs), so the page can say so before anyone clicks.
 */
async function getLookUsage(
  pr: Project,
  entities: Entity[],
  state: Record<string, unknown> | null,
  candidates: Candidate[],
): Promise<Map<string, LookUse[]>> {
  const processed = new Set((state?.processedJobs ?? []) as string[])
  const [queue, generating] = await Promise.all([readJsonl<QueueJob>(pr.P.queue), getGeneratingJobIds(pr, processed)])
  const out = new Map<string, LookUse[]>()
  const add = (token: string, use: LookUse) => {
    const [ref, variantIn] = String(token).replace(/^@/, '').split('/')
    const ent = entities.find((x) => x.id === ref || x.short_id === ref)
    const variant = (variantIn || ent?.canonical_variant || '').toUpperCase()
    if (!ent || !variant) return
    const key = `${ent.id}|${variant}`
    const list = out.get(key) ?? []
    if (!list.some((u) => u.label === use.label)) list.push(use)
    out.set(key, list)
  }
  for (const j of queue) {
    if (processed.has(j.jobId)) continue
    for (const t of j.refs ?? []) add(t, { label: j.label ?? j.jobId, state: generating.has(j.jobId) ? 'generating' : 'queued' })
  }
  for (const c of candidates) {
    for (const t of c.sidecar.refs ?? []) add(t, { label: c.sidecar.label ?? c.sidecar.jobId, state: 'review' })
  }
  return out
}

/**
 * Is the worker running, and is it running the current code?
 *
 * The worker loads its code once, at start. A worker started before an update
 * keeps running without it, which looks exactly like "the button does nothing".
 * Its lock file holds the pid and the time it started (worker/lib/locks.mjs), so
 * compare that time with the newest file in worker/. A lock whose pid is dead, or
 * taken before this boot, is a crashed worker, not a running one. A lock not touched
 * for a while is a machine that slept, and its worker is still running (locks.mjs).
 */
export async function getWorkerStatus(pr: Project): Promise<WorkerStatus> {
  const autostartOff = autostartBlockedReason()
  const paused = workersPaused()
  const stopRequested = stopFlagKind(pr.P.stopFlag) === 'stop'
  const lock = await readLock(pr.P.workerLock)
  if (!lock || lockIsStale(lock)) {
    return { running: false, outdated: false, autostartOff, paused, stopRequested, lastOutput: await lastWorkerOutput(pr) }
  }
  const startedMs = lock.startedMs

  const dir = path.join(process.cwd(), 'worker')
  const libs = await fs.readdir(path.join(dir, 'lib'), { recursive: true }).catch(() => [] as string[])
  const files = ['worker.mjs', 'config.json', ...libs.map((f) => path.join('lib', f))]
  const times = await Promise.all(files.map((f) => fs.stat(path.join(dir, f)).then((s) => s.mtimeMs, () => 0)))
  // A second of slack: an editor can touch a file in the same moment the worker starts.
  return {
    running: true, outdated: Math.max(...times) > startedMs + 1000, startedAt: new Date(startedMs).toISOString(),
    autostartOff, paused, stopRequested,
  }
}

/**
 * The end of a stopped worker's console (queue/worker.stdout.log): why it would
 * not start ("Refusing to start ...", "already running", a crash), so a worker
 * that keeps failing says so instead of "starting..." for ever.
 */
async function lastWorkerOutput(pr: Project): Promise<string | null> {
  const text = await readTail(pr.P.workerStdout, 8 * 1024).catch(() => '')
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)
  return lines.length ? lines.slice(-3).join('\n').slice(-600) : null
}

/** Index-op requests the worker has not applied yet. The pages that made them say so. */
export async function getPendingIndexOps(pr: Project): Promise<IndexOp[]> {
  const [ops, state] = await Promise.all([readJsonl<IndexOp>(pr.P.indexOps), getWorkerState(pr)])
  const processed = new Set((state?.processedOps ?? []) as string[])
  return ops.filter((o) => !processed.has(o.id))
}

// ---------------------------------------------------------------- reference studio

async function studioInputs(pr: Project) {
  const [requests, events, queue, state, ledgerText] = await Promise.all([
    readJsonl<{ id: string; ts: string; type: string; sessionId?: string }>(pr.P.jobRequests),
    readJsonl<{ event: string; sessionId?: string; reqId?: string }>(pr.P.jobRequestResults),
    readJsonl<QueueItem>(pr.P.queue),
    getWorkerState(pr),
    readText(pr.P.ledger),
  ])
  return { requests, events, queue, state, ledgerText }
}

/** One studio session, rebuilt from the request, result and queue files and _staging (lib/studio.ts). */
export async function getStudioSession(pr: Project, sessionId: string): Promise<StudioSession> {
  const { requests, events, queue, state, ledgerText } = await studioInputs(pr)
  const processed = (state?.processedJobs ?? []) as string[]
  type Staged = { sidecar: Parameters<typeof foldStudio>[1]['staged'][number]['sidecar']; present: string[] }
  // In parallel, and job.json through the per-render cache: References lists up to
  // a dozen sessions, and each one used to walk every staging folder in turn.
  const names = await fs.readdir(pr.P.staging).catch(() => [] as string[])
  const staged = (await Promise.all(names.map(async (name): Promise<Staged | null> => {
    const dir = path.join(pr.P.staging, name)
    try {
      const sidecar = JSON.parse(await readText(path.join(dir, 'job.json')))
      if (sidecar?.studio?.sessionId !== sessionId) return null
      return { sidecar, present: (await fs.readdir(dir)).filter((f) => f !== 'job.json') }
    } catch { return null /* not a job folder */ }
  }))).filter((s): s is Staged => s !== null)
  const ledgerHf: Record<string, { hfJobId: string; state: string }> = {}
  for (const row of parseLedger(ledgerText).rows) {
    if (queue.some((q) => q.jobId === row.job_id && q.studio?.sessionId === sessionId)) ledgerHf[row.job_id] = { hfJobId: row.hf_job_id, state: row.state }
  }
  const session = foldStudio(sessionId, {
    requests, events, queue, processedJobs: processed,
    held: (state?.held ?? {}) as Record<string, { reason: string }>,
    failedJobs: (state?.failedJobs ?? {}) as Record<string, { reason: string }>,
    staged, ledgerHf,
    generating: [...(await getGeneratingJobIds(pr, new Set(processed)))],
  })
  const inputs: Record<string, string> = {}
  for (const f of await fs.readdir(path.join(pr.P.uploads, sessionId)).catch(() => [] as string[])) {
    const m = f.match(/^(u\d{1,3})\./)
    if (m) inputs[`studio:${sessionId}/${m[1]}`] = `09_OUTPUT/_uploads/${sessionId}/${f}`
  }
  return { ...session, inputs }
}

/** Open studio sessions, newest first, with what each is for. */
export async function listStudioSessions(pr: Project): Promise<{ sessionId: string; label: string; startedAt: string | null; results: number }[]> {
  const { requests, events } = await studioInputs(pr)
  const out = []
  for (const id of openSessionIds(requests, events).slice(0, 12)) {
    const s = await getStudioSession(pr, id)
    out.push({
      sessionId: id,
      label: s.proposal?.name ?? s.entity ?? 'new reference',
      startedAt: s.startedAt,
      results: s.tries.reduce((n, t) => n + t.results.filter((r) => !r.picked).length, 0),
    })
  }
  return out
}
