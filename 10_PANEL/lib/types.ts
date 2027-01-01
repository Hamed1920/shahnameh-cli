import type { Amount, Provider } from './money.ts'

/** discarded: out of Review and kept in 09_OUTPUT/_discarded -- nothing filed or generated, no note. */
export type Verdict = 'accepted' | 'denied' | 'discarded'

export interface Entity {
  id: string
  short_id: string
  kind: string
  number: string
  slug: string
  name: string
  family: string
  status: string
  canonical_variant: string
  variant_count: string
  folder: string
  related: string
  flags: string
  description: string
}

export interface AssetRow {
  filename: string
  entity_id: string
  variant: string
  take: string
  role: string
  status: string
  folder: string
  source: string
  original_filename: string
  added: string
  notes: string
}

/** Written by the worker beside each downloaded batch: _staging/<hfJobId>/job.json */
/** A video somebody uploaded (worker/lib/video-upload.mjs). */
export interface UploadedVideo { requestId: string; originalName: string; width: number; height: number }

export interface StagingSidecar {
  jobId: string
  parentJobId: string | null
  hfJobId: string
  attempt: number
  /** A 1080p of a draft: which version of it, and which attempt of the plan it came from (when sent from Review). */
  finalVersion?: number
  fromAttempt?: number
  /** The draft this take finished. Absent on a final that was a new generation. */
  convertedFrom?: string
  /** Made as a Higgsfield draft, so that approving it untouched can finish this very draft at full quality. */
  hfDraft?: boolean
  /** An API draft can be finished until then; after it, a 1080p is a new generation. */
  draftExpiresAt?: string
  /** draft = cheap preview; approving it queues the final. null for stills. */
  stage: 'draft' | 'final' | null
  label: string | null
  target: string
  variant: string
  model: string
  prompt: string
  /** The prompt as written, before the worker added rules and revision notes. Absent on old takes. */
  basePrompt?: string
  /** The notes this attempt was regenerated with, oldest first. */
  revisionNotes?: string[]
  params: Record<string, string>
  refs: string[]
  createdAt: string
  costCredits: number | null
  /** How it was generated. Absent = the CLI. An API take has costUsd and no costCredits. */
  provider?: Provider
  costUsd?: number | null
  candidates: { file: string; take: string; resultUrl: string }[]
  /** An upscaled copy of another take: what it was made from, and whether its sound was lost on the way. */
  upscale?: { from: string | null; hfJobId: string; take: string; tool?: string; /** Topaz ran another model than the one asked for: its id. */ ranAs?: string; soundLost?: boolean }
  /** Brought in with "Upload a video" on Review: never generated, so never regenerated. */
  uploaded?: UploadedVideo
}

export interface Candidate {
  hfJobId: string
  take: string
  /** project-relative, forward-slashed */
  path: string
  resultUrl: string
  sidecar: StagingSidecar
  decided: ReviewDecision | null
  /** A previous decision on this candidate the worker could not apply, and why. */
  failedDecision?: { id: string; reason: string } | null
}

export interface ReviewDecision {
  id: string
  ts: string
  reviewer: string
  /** The machine whose panel recorded it; only that machine's worker applies it. Absent on older lines. */
  machine?: string
  candidate: string
  jobId: string
  hfJobId: string
  target: string
  variant: string
  take: string
  verdict: Verdict
  /** Why it failed, or — for accepts — why it worked. Both feed the learning corpus. */
  notes: string
  tags: string[]
  model: string
  requeue: boolean
  /** Audio for the job this decision queues (revision or final). Absent when nothing is queued. */
  sound?: boolean
  promotedTo?: string
  /** English version of the note. When present it is what the model reads. */
  notesEn?: string
  /**
   * The full ordered reference list for the job this decision queues. Absent
   * means unchanged. `upload:<id>` entries are placeholders the worker swaps
   * for the token of the filed upload.
   */
  refs?: string[]
  /** The references the candidate was generated with, kept for the diff. */
  refsBefore?: string[]
  uploads?: ReviewUpload[]
  /**
   * A whole new prompt for the regeneration (Deny, "Replace prompt"), instead of
   * a note added to the old one. The regeneration uses it alone: earlier
   * revision notes were written against the old prompt and are not carried over.
   */
  prompt?: string
  /**
   * Only on a denied FINAL that is regenerated: "final" is Modify (the same 1080p, with the changes),
   * "draft" is Deny (a cheap draft again, as for any rejected take). Absent on an older decision, which keeps
   * the stage it was.
   */
  regenStage?: 'draft' | 'final'
  /** Only false is ever written: an accepted draft the reviewer asked to render again from scratch instead of finishing it. */
  convert?: boolean
  /** Only true is ever written: an accepted draft that queues NO 1080p (another attempt of the plan is the one going to 1080p). */
  noFinal?: boolean
  /** The final of an accepted draft at another resolution than the usual one (4k). */
  finalResolution?: string
}

export interface ReviewUpload {
  id: string
  /** Project-relative, under 09_OUTPUT/_uploads. */
  file: string
  originalName: string
  /** variant = a new look of an existing entity; new = a new entity. */
  mode: 'variant' | 'new'
  /** Full entity id, for mode=variant. */
  entity?: string
  /**
   * Another look of the NEW entity an earlier upload in this same request
   * proposes: its upload id. Only with mode=variant and an empty `entity`, and
   * exactly one level deep -- a grouped upload can never itself be grouped, so
   * a cycle cannot be written down. Allowed on a References batch add and
   * refused everywhere else, so nothing else has to learn about it.
   */
  groupOf?: string
  /** For mode=new. The worker allocates the number. */
  kind?: string
  name?: string
  description?: string
  role: string
  descriptor: string
}

/** One line of FILINGS.jsonl. */
export interface Filing {
  /** The Review decision that carried the upload. Absent on a Regenerate upload. */
  decisionId?: string
  /** The Regenerate request (JOB_REQUESTS.jsonl) that carried the upload. */
  requestId?: string
  uploadId?: string
  ok: boolean
  token?: string
  entity?: string
  filename?: string
  reason?: string
  ts: string
}

/** An entity as the reference picker needs it. */
export interface CatalogEntity {
  id: string
  shortId: string
  kind: string
  slug: string
  name: string
  canonical: string
  variants: { variant: string; path: string }[]
}

export type LearningStatus = 'proposed' | 'approved' | 'rejected'

export interface Learning {
  id: string
  scope: { kind: string | null; entity: string | null; family: string | null }
  rule: string
  evidence: string[]
  status: LearningStatus
  created: string
  decidedBy?: string
  decidedAt?: string
}

/** A reference named in a rule or a note, resolved to the picture it stands for. */
export interface RefView {
  /** As written, e.g. @CHR-002/V02. */
  token: string
  /** Project-relative; null when it does not resolve today. */
  path: string | null
  /** The entity's name, when it is in the index. */
  name: string | null
  kind: string | null
  /** Why it does not resolve, when it does not. */
  stale?: string
}

/** Rule or note text, with each @-reference split out so it can be drawn as its picture. */
export type TextSegment = { text: string } | { ref: RefView }

/** Who a rule applies to, in words and, for one entity, its current look. */
export interface ScopeView {
  level: 'entity' | 'family' | 'kind' | 'global'
  /** Groups rules on the page: the entity id, family, kind, or "global". */
  key: string
  label: string
  sublabel: string | null
  /** The entity's canonical look. */
  path: string | null
}

/** One review decision a rule was distilled from, with the take it was about. */
export interface EvidenceView {
  id: string
  /** False when the decision is no longer in the review log. */
  found: boolean
  verdict: Verdict | null
  title: string
  where: string
  /** Project-relative, when the take is on disk. */
  file: string | null
  missing: string | null
  notes: TextSegment[]
  notesEn: string | null
  ts: string | null
}

export interface LearningView {
  id: string
  status: LearningStatus
  rule: string
  segments: TextSegment[]
  /** Every distinct reference the rule names: the pictures a prompt under it is sent. */
  refs: RefView[]
  scope: ScopeView
  evidence: EvidenceView[]
  created: string
  decidedAt: string | null
}

export interface QueueItem {
  jobId: string
  parentJobId: string | null
  attempt: number
  target: string
  variant: string
  model: string
  prompt: string
  params: Record<string, string>
  refs: string[]
  enqueuedAt: string
  enqueuedBy: string
  /**
   * A reference-studio try (worker/lib/studio.mjs). Its `target` is empty
   * (the empty string here, null in the file) when it is for a new thing, which is
   * numbered only when a result is picked.
   */
  studio?: { sessionId: string; genId: string; proposal?: { kind: string; name: string; description?: string } }
  /** Who it generates through; absent = the CLI. */
  provider?: Provider
  /** Runs ahead of batch work: someone is waiting on it in an open dialog. */
  priority?: boolean
  /** A 1080p of a draft: which version of it (1, 2...) and, when sent from Review, which attempt it came from. */
  stage?: 'draft' | 'final' | null
  finalVersion?: number
  fromAttempt?: number
  /** The Higgsfield draft this job finishes. Absent when it is a new generation. */
  draftJobId?: string
  /** The Upscale button (worker/lib/upscale.mjs): the same video made larger. Never generated again from its prompt. */
  upscale?: { requestId: string; priceId: string; hfJobId: string; take: string; file: string; tool?: string; estimate?: number; from: string | null; hasAudio?: boolean }
  uploaded?: UploadedVideo
}

/** A prompt reference token paired with the asset it resolved to, if any. */
export interface ResolvedReference {
  /** The token as written in the job, e.g. SHM-CHR-001-ZAHHAK/V02/T01. */
  token: string
  /** Project-relative, forward-slashed. Null when nothing on disk matches. */
  path: string | null
  /** Why a token no longer resolves (a look archived, a file gone), when that is known. */
  stale?: string
  /** A token for the same entity that does resolve today, offered as a one-click fix. */
  suggest?: { token: string; path: string }
}

/** What became of sending a draft to 1080p (lib/finalize.ts): the final's job, and where it stands. */
export interface FinalOf {
  /** The final's job id; null while the request has not been turned into a job yet. */
  jobId: string | null
  /** 1 for the first 1080p of this draft, 2 for the next... */
  version: number
  state: 'requested' | 'queued' | 'generating' | 'done' | 'failed'
  /** What it renders at; absent on a record that does not say. */
  resolution?: string
}

/** One earlier attempt at the same shot, for the review history. */
export interface AttemptEntry {
  jobId: string
  /** One per result (a job can have several): what the list is keyed by. */
  key: string
  /** The job ended without a take. Listed so the gap is explained; it has no number. */
  failed: boolean
  /** Why it failed, when the worker said. */
  failReason: string | null
  /**
   * Which attempt at the PLAN this is, counting every one in the order it was made: 1, 2, 3. The worker's own
   * `attempt` is a revision counter that a 1080p final repeats from its draft, so it is not what to show.
   * 0 for a failed job, which produced nothing to count.
   */
  number: number
  /** The decision recorded about this attempt, when there is one. */
  decisionId: string
  /**
   * The attempt this one was continued from, when that is not simply the one before it (a "Continue from here"
   * on an earlier attempt). Null for an ordinary next attempt.
   */
  from: number | null
  /**
   * Everything the confirmation panel needs to start another attempt from this one ("Continue from here"):
   * its prompt, references, model, stage and settings. Null when the queue record is gone.
   */
  source: RegenerateSource | null
  /**
   * The prompt that attempt was told: what was written plus its revision notes, as buildPrompt lays them out,
   * without the learnings the worker adds. What Copy prompt copies. Empty when the queue record is gone.
   */
  effectivePrompt: string
  attempt: number
  stage: 'draft' | 'final' | null
  verdict: Verdict | null
  notes: string
  tags: string[]
  decidedAt: string | null
  /** Project-relative video, where the worker left it. Null if it cannot be found. */
  video: string | null
  refs: string[]
  /** This draft's own 1080p versions, oldest first (from Accept or from Send to 1080p). Empty when it has none. */
  finals: FinalOf[]
  /** A draft that generated: it can be sent to 1080p from here, as often as wanted, whatever was decided about it. */
  canFinalize: boolean
  finalizeCost: Amount | null
  /** What this attempt was made with. */
  provider: Provider
  /** Whether its 1080p can be this very draft (lib/finalize.ts newGenerationNote). */
  draftInfo: import('./finalize').DraftInfo
}

/** Everything the review page shows about a candidate beyond the file itself. */
export interface ReviewContext {
  /** Block label from the source document, e.g. P01. */
  label: string | null
  episode: string | null
  scene: string | null
  shot: string | null
  /** Shot titles from the prompt, e.g. ["Convergence", "The Final Approach"]. */
  beats: string[]
  /** Earlier attempts, oldest first. */
  history: AttemptEntry[]
  /** Attempts made after this take, oldest first: this one is not the last. */
  later: AttemptEntry[]
  /** This take's prompt with its revision notes (see AttemptEntry.effectivePrompt). */
  effectivePrompt: string
  /** This take's place among every attempt at the plan, history included: the number to show. */
  attemptNumber: number
  /** The newest output of this plan, whichever take is open (lib/attempts.ts). */
  latest: import('./attempts').LatestMade | null
  /** The attempt this take was continued from, when that is not simply the one before it. */
  attemptFrom: number | null
  /** The same three as on an AttemptEntry, for the take on screen. */
  ownFinals: FinalOf[]
  canFinalize: boolean
  /** Every 1080p of every attempt of this plan, the take on screen included. */
  finals: { number: number; jobId: string | null; state: FinalOf['state']; version: number }[]
  /** What the next generation would cost through the provider switched on now; null when there is nothing to go on. */
  cost: { regenerate: Amount | null; final: Amount | null; /** One more try as a cheap draft: what Deny costs on a final. */ draft: Amount | null }
}

export interface ReviewItem {
  candidate: Candidate
  /** The references the job was generated with, resolved. */
  editable: ResolvedReference[]
  /** An entity target's canonical plate when it is not among the refs: compare only. */
  plate: ResolvedReference | null
  context: ReviewContext
  /** Where the upscales of this take stand, one per tool asked for. */
  upscales: import('./upscale').UpscaleView[]
}

// ---------------------------------------------------------------- References page

/** One look (variant) of an entity; takes are counted, the highest shown. */
/** Something that will still read a look's file. */
export interface LookUse {
  /** "P12", or the job id when a job has no shot label. */
  label: string
  /** generating / queued: the worker refuses to archive or move the look until it is done.
   *  review: a video waiting for review; archiving or moving retargets its references. */
  state: 'generating' | 'queued' | 'review'
}

export interface LibraryLook {
  variant: string
  usedBy: LookUse[]
  takes: number
  role: string
  status: string
  /** Project-relative file of the highest take. */
  path: string
  filename: string
  source: string
  added: string
}

export interface LibraryEntity {
  id: string
  shortId: string
  kind: string
  number: string
  slug: string
  name: string
  family: string
  status: string
  canonical: string
  description: string
  flags: string[]
  looks: LibraryLook[]
}

export interface ArchivedLook {
  archiveId: string
  shortId: string
  entityId: string
  variant: string
  take: string
  role: string
  /** Project-relative, under 09_OUTPUT/_archive. */
  file: string
  by: string
  ts: string
}

export type IndexOpType =
  | 'add' | 'retire' | 'restore' | 'status' | 'canonical' | 'role' | 'rename' | 'archive' | 'unarchive' | 'move'
  /** Footage moves to another episode: the shot keeps its takes, gets the next free scene there. */
  | 'move-shot'
  /** An episode starts: the worker makes its folder, so it exists before it holds anything. */
  | 'new-episode'
  /** An episode's readable name changes. Its number never does. */
  | 'rename-episode'
  /** Footage put into an episode by hand: filed as a new scene, or a new take of one. */
  | 'add-shot'
  /** A shot leaves its episode for 09_OUTPUT/_archive. Not a delete: it can be put back. */
  | 'archive-shot'
  /** An archived shot goes back to the episode it came from. */
  | 'restore-shot'
  /** An empty episode's folder goes. Its number stays spent for ever. */
  | 'remove-episode'

/** One file being put into an episode by hand (an 'add-shot' op). */
export interface FootageUpload {
  /** u1, u2 ... within this request. */
  id: string
  /** Project-relative, under 09_OUTPUT/_uploads/<op id>/. */
  file: string
  originalName: string
  /**
   * 'next' takes the next free scene of the episode. An SCnnn that the episode
   * already uses files this as another take of it. Nothing else is accepted:
   * scene numbers are allocated, never typed.
   */
  scene: string
}

export interface IndexOp {
  id: string
  ts: string
  reviewer: string
  type: IndexOpType
  [key: string]: unknown
}

export interface IndexOpResult {
  opId: string
  ok: boolean
  summary?: string
  reason?: string
  ts: string
}

/** One shot that changed episode, as the worker recorded it. */
export interface ShotMove {
  opId: string
  from: string
  to: string
  files: { from: string; to: string }[]
  ts: string
}

/** A move the worker refused, so the page that asked can say what happened. */
export interface ShotMoveFailure {
  opId: string
  episode: string
  shots: string[]
  reason: string
  ts: string
}

/** Moves asked for and not applied yet, plus recent refusals. Plain objects: this crosses to the client. */
export interface ShotMoveRequests {
  /** Shot id -> the episode it has been asked to move to. */
  pending: Record<string, string>
  failed: ShotMoveFailure[]
}

/**
 * Where footage went, folded. Plain objects: this crosses to the client.
 * A shot moved twice is followed all the way, so the oldest id still resolves.
 */
export interface ShotMoves {
  /** Old shot id -> the id it has now. */
  shot: Record<string, string>
  /** Old project-relative file -> where that file is now. */
  file: Record<string, string>
  /** Old shot id -> the folder its takes are in now. */
  folder: Record<string, string>
}

export interface WorkerStatus {
  running: boolean
  /** Why the panel will not start the worker on this machine, or null when it keeps it running. */
  autostartOff?: string | null
  /** Running, but started before its code last changed, so newer features are missing. */
  outdated: boolean
  startedAt?: string
  /** "Stop all workers" is in force: none is started until "Start workers". */
  paused?: boolean
  /** This project's worker was asked to stop (queue/worker.stop), and stays stopped. */
  stopRequested?: boolean
  /** Not running: the last lines its console printed, which usually say why. */
  lastOutput?: string | null
}

export interface LibraryData {
  entities: LibraryEntity[]
  archived: ArchivedLook[]
  /** Requested but not yet applied by the worker. */
  pending: IndexOp[]
  /** Most recent outcomes, newest first, joined with their request. */
  results: (IndexOpResult & { type?: IndexOpType })[]
  worker: WorkerStatus
}

// ---------------------------------------------------------------- Prompts page / job requests

/** Batch-wide settings the Prompts page applies to every row that has no override. */
export interface BatchDefaults {
  model: string
  aspect_ratio: string
  duration: number
  stage: 'draft' | 'final'
  /** What final rows on the default model render at, when not the usual resolution (4k). */
  finalResolution?: string
  generate_audio: boolean
  /** The default model's own settings (Kling's mode, ...), for rows that use that model. */
  extra?: Record<string, string>
}

/** One row of a submitted batch, as the worker validates it. `target` may be `NEW/KIND/SLUG`. */
export interface BatchJobInput {
  key: string
  label: string | null
  target: string
  newEntity?: { kind: string; slug: string; name?: string; description?: string }
  variant: string | null
  model: string | null
  stage?: 'draft' | 'final' | null
  refs: string[]
  params: Record<string, string | number | boolean>
  /** Verbatim. Never reworded by the panel or the worker. */
  prompt: string
}

interface JobRequestBase {
  id: string
  /** Stamped by the panel; the worker follows it. Absent = the CLI. */
  provider?: Provider
  ts: string
  reviewer: string
}

export type JobRequest =
  | (JobRequestBase & {
      type: 'batch.submit'
      batchId: string
      name: string
      /** `library`: started again from the prompt library; `files` holds the job it was copied from. */
      source: { kind: 'paste' | 'files' | 'library'; files: string[] }
      defaults: BatchDefaults
      jobs: BatchJobInput[]
      /**
       * Files added on the Prompts page. Rows name them as `upload:<id>`; the
       * worker files them into the index when it validates the batch and swaps
       * each placeholder for the token it was filed as.
       */
      uploads?: ReviewUpload[]
    })
  | (JobRequestBase & { type: 'batch.approve'; batchId: string; expectedTotal: number | null; /** For a batch priced in dollars. */ expectedTotalUsd?: number | null })
  | (JobRequestBase & { type: 'batch.discard'; batchId: string })
  | (JobRequestBase & {
      type: 'regenerate'
      jobId: string
      decisionId: string
      note?: string
      sound?: boolean
      /** Overrides. Anything absent is kept from the accepted job. */
      prompt?: string
      /** `upload:<id>` entries are placeholders the worker swaps for the filed upload's token. */
      refs?: string[]
      model?: string
      stage?: 'draft' | 'final'
      variant?: string
      params?: Record<string, string | number | boolean>
      /** Images added in the dialog. The worker files them before it queues anything. */
      uploads?: ReviewUpload[]
    })
  /** An earlier draft take sent to 1080p (worker/lib/job-requests.mjs 'finalize'). */
  | (JobRequestBase & { type: 'finalize'; jobId: string; decisionId?: string; /** The attempt's number on Review, for naming its 1080p. */ attemptNumber?: number; /** Confirmed as "another 1080p" of a draft that already has one waiting. */ again?: boolean; /** Another resolution than the usual final (4k). */ resolution?: string })
  /** The Upscale button on Review (worker/lib/upscale.mjs): what it costs, then yes. */
  | (JobRequestBase & { type: 'upscale.price'; hfJobId: string; take: string; tool?: string; /** An accepted take (Decided): its job, and where it is filed. */ jobId?: string; file?: string })
  | (JobRequestBase & { type: 'upscale.approve'; priceId: string; expectedTotal: number | null; expectedTotalUsd?: number | null })
  /** "Upload a video" on Review (worker/lib/video-upload.mjs). `target` is a shot in use, or NEXT/EPnnn. */
  | (JobRequestBase & { type: 'video.upload'; file: string; originalName: string; target: string; label?: string })
  /** Fetch the Higgsfield model list again (worker/lib/models.mjs). */
  | (JobRequestBase & { type: 'models.refresh' })
  /** A generation that failed: run it again as queued, on the machine that asks... */
  | (JobRequestBase & { type: 'job.retry'; jobId: string })
  /** ...or take it off the Queue page. */
  | (JobRequestBase & { type: 'job.dismiss'; jobId: string })
  /** A failed job's take that Higgsfield made anyway: fetched, not generated again. */
  | (JobRequestBase & { type: 'job.adopt'; jobId: string; hfJobId: string })
  /** A queued job taken out before it generates (worker/lib/job-requests.mjs 'job.cancel'). */
  | (JobRequestBase & { type: 'job.cancel'; jobId: string; reason?: string })
  | (JobRequestBase & { type: 'job.import'; items: { hfJobId: string; target: string; cost: number; label?: string; variant?: string }[] })
  // The reference studio (worker/lib/studio.mjs).
  | (JobRequestBase & {
      type: 'studio.price'
      sessionId: string
      genId: string
      /** An existing entity (the pick becomes a new look of it)... */
      target?: { entity: string }
      /** ...or a new thing, numbered only when a result is picked. */
      proposal?: StudioProposal
      model: string
      prompt: string
      /** @-tokens, `studio:<session>/uN` (a file dropped in), `staged:<hfJobId>/Tnn` (an earlier try). */
      refs: string[]
      params: Record<string, string | number | boolean>
      count: number
    })
  | (JobRequestBase & { type: 'studio.approve'; sessionId: string; genId: string; expectedTotal: number | null; expectedTotalUsd?: number | null })
  | (JobRequestBase & {
      type: 'studio.pick'
      sessionId: string
      hfJobId: string
      take: string
      fileAs: { mode: 'variant'; entity: string } | ({ mode: 'new' } & StudioProposal)
      role: string
      descriptor: string
    })
  | (JobRequestBase & { type: 'studio.close'; sessionId: string })

export interface StudioProposal { kind: string; name: string; description?: string }

export type JobRequestType = JobRequest['type']

/** One line of JOB_REQUEST_RESULTS.jsonl. Every line names the batch or request it belongs to. */
export type JobRequestEvent = { batchId?: string | null; reqId?: string; ts: string } & (
  | { event: 'validated'; jobs: { key: string; ok: boolean; reason?: string; target: string; jobId: string }[]; newEntities: { key: string; kind: string; slug: string }[] }
  | { event: 'rejected'; reason: string }
  | { event: 'price'; key: string; credits: number | null; reason?: string | null; provider?: Provider; usd?: number | null }
  | { event: 'priced'; total: number | null; unpriced: number; provider?: Provider; totalUsd?: number | null }
  | { event: 'queued'; jobIds: Record<string, string>; assigned: { key: string; proposal: string; id: string; shortId: string }[]; total: number | null; ceilingNote?: string; provider?: Provider; totalUsd?: number | null }
  | { event: 'discarded' }
  | { event: 'error'; reason: string; sessionId?: string; genId?: string }
  | { event: 'models'; count: number; usable: number }
  | { event: 'uploaded'; target: string; jobId: string }
  | { event: 'upscale.received' }
  | { event: 'upscale.priced'; credits?: number; usd?: number; estimated?: boolean }
  | { event: 'upscale.error'; reason: string }
  | { event: 'studio.received'; sessionId: string; genId: string }
  | { event: 'studio.priced'; sessionId: string; genId: string; credits: number | null; count: number; total: number | null; reason?: string | null; provider?: Provider; usd?: number | null; totalUsd?: number | null }
  | { event: 'studio.error'; sessionId: string; genId: string; reason: string }
  | { event: 'studio.queued'; sessionId: string; genId: string; jobIds: string[]; total: number | null }
  | { event: 'studio.picked'; sessionId: string; hfJobId: string; take: string; token: string; entity: string }
  | { event: 'studio.closed'; sessionId: string; putAway: number }
)

export type BatchStatus = 'received' | 'validated' | 'pricing' | 'priced' | 'approving' | 'queued' | 'discarded' | 'rejected'

export interface BatchJobView {
  key: string
  label: string | null
  target: string
  assignedId: string | null
  jobId: string | null
  model: string
  stage: 'draft' | 'final' | null
  ok: boolean
  reason: string | null
  cost: Amount | null
  /** Why the worker could not price this row, when it could not. */
  priceReason: string | null
  prompt: string
}

/** A submitted batch as the Prompts page shows it, folded from requests and events. */
export interface BatchView {
  batchId: string
  name: string
  submittedAt: string
  status: BatchStatus
  jobs: BatchJobView[]
  /** What it was submitted for, and so priced in: the switch flipping later changes neither. */
  provider: Provider
  total: Amount | null
  unpriced: number
  /** The last error or refusal, if any. */
  message: string | null
  ceilingNote: string | null
  newEntities: { key: string; kind: string; slug: string; assigned: string | null }[]
  /** Request ids the worker has not processed yet. */
  pending: string[]
}

/** The accepted job as the Regenerate dialog starts from it. */
export interface RegenerateSource {
  prompt: string
  /**
   * The references to start from: what the take was made with, plus whatever
   * the accept decision changed (which only its follow-up final received).
   * Each is resolved against the index as it is now.
   */
  refs: ResolvedReference[]
  model: string
  stage: 'draft' | 'final' | null
  variant: string
  params: Record<string, string | number | boolean>
  revisionNotes: string[]
  /** The job that made the take. */
  jobId: string
  attempt: number
  /** The full prompt the take was actually sent with: notes and learnings included. */
  sentPrompt: string
}

/** One prompt in the Prompts page library: a job and every attempt queued after it, shown as its latest attempt. */
export interface PromptLibraryItem {
  /** The first job in the chain. */
  rootJobId: string
  /** The latest attempt, which the Generate dialog starts from. */
  jobId: string
  label: string | null
  target: string
  attempts: number
  enqueuedAt: string
  prompt: string
  refs: string[]
  model: string
  stage: 'draft' | 'final' | null
  variant: string
  params: Record<string, string | number | boolean>
  /** Notes the latest attempt carried. A fresh run does not inherit them. */
  revisionNotes: string[]
  state: 'queued' | 'generating' | 'failed' | 'to-review' | 'accepted' | 'denied' | 'discarded'
  /** Why it failed, or why a queued one is held (not signed in, over a ceiling). */
  note: string | null
}

/** A Regenerate request and what became of it, for the Decided page. */
export interface RegenerationView {
  reqId: string
  ts: string
  note: string
  sound: boolean | null
  state: 'waiting' | 'queued' | 'rejected'
  jobId: string | null
  reason: string | null
}

/**
 * One output of a shot: a take that was generated, filed, or turned down.
 *
 * Every file the shot has ever produced that is still on disk, so its history
 * can be watched rather than read about. A denied take is kept -- nothing is
 * deleted here -- and is part of how the shot got where it is.
 */
export interface ShotOutput {
  /** Project-relative. */
  file: string
  /** T01, T02 ... -- the take, from the filename when it is filed. */
  take: string
  /** What was decided about it, when anything was. */
  verdict: Verdict | null
  stage: 'draft' | 'final' | null
  attempt: number
  ts: string
  /** Why it was accepted or denied, as written at the time. */
  notes: string
  /** In the episode's shots folder: this one is the footage, not a record of it. */
  filed: boolean
  isVideo: boolean
}

/** Where one scene of an episode stands, for the Episodes page. */
export interface EpisodeScene {
  /** The shot id as it is now: SHM-EP001-SC004-SH0010. */
  shot: string
  /** SC004. */
  scene: string
  /** The prompt block it came from (P05), when the queue or a sidecar carries one. */
  label: string | null
  /**
   * accepted: a take is filed. review: one is waiting to be decided.
   * generating / queued: the worker has it. denied: every take so far was
   * turned down. planned: a target with nothing generated against it yet.
   */
  state: 'accepted' | 'review' | 'generating' | 'queued' | 'denied' | 'planned'
  /**
   * The pass the shown take came from. An approved 480p `draft` is accepted but
   * not finished -- its 1080p final may still be queued, or have been denied --
   * so it must not read the same as a filed final.
   */
  stage: 'draft' | 'final' | null
  /** The accepted take on disk, project-relative, for a thumbnail. */
  file: string | null
  /** Accepted takes of this shot. */
  takes: number
  /** Credits every generation against this shot has cost, from the ledger. */
  credits: number
  /** Dollars, for the ones made through the API. Never added to the credits. */
  usd: number
  /** The episode it has been asked to move to and the worker has not moved it to yet. */
  movingTo: string | null
  /** Every output this shot has, oldest first. */
  outputs: ShotOutput[]
  /** The plan's history: every prompt that was queued against it, oldest first. */
  plan: PlanRevision[]
}

/** One version of a plan: the prompt as it was queued, and what changed it. */
export interface PlanRevision {
  jobId: string
  parentJobId: string | null
  attempt: number
  stage: 'draft' | 'final' | null
  ts: string
  model: string
  /** The prompt as authored (before references were expanded). */
  prompt: string
  refs: string[]
  /** What the reviewer asked to change, when this revision came from one. */
  notes: string[]
  /** The prompt differs from the revision before it. */
  changed: boolean
}

/** One episode, as the Episodes page reads it. */
export interface EpisodeBoard {
  id: string
  title: string
  /** The folder under 07_EPISODES, or null while the episode has none yet. */
  dir: string | null
  scenes: EpisodeScene[]
  counts: {
    scenes: number
    /** Accepted, draft or final. */
    accepted: number
    /** Accepted as a 480p draft only: the final is not filed. */
    drafts: number
    review: number
    working: number
    denied: number
    planned: number
  }
  credits: number
  usd: number
}

/** A shot taken out of an episode, sitting in 09_OUTPUT/_archive until it is put back. */
export interface ArchivedShot {
  archiveId: string
  /** The shot id it had, and will have again: its number was never reissued. */
  shot: string
  episode: string | null
  /** Project-relative, for a thumbnail. */
  file: string | null
  takes: number
  by: string
  ts: string
}

/** One accepted take, as the "add outputs" picker offers it. */
export interface AcceptedTake {
  /** The shot id as it is now. Footage moves as a whole shot, so this is the unit. */
  shot: string
  /** EP001, or null for a design image filed under an entity -- which cannot move. */
  episode: string | null
  scene: string | null
  /** The prompt block (P05) or whatever the shot is called. */
  label: string
  /** Project-relative, for a thumbnail. */
  file: string | null
  /**
   * Filed as footage in an episode, which is the only thing that can move. An
   * approved 480p draft has a file -- in 09_OUTPUT/_drafts -- and is not this.
   */
  filed: boolean
  isVideo: boolean
  /** Accepted takes of this shot. */
  takes: number
  /** Newest accepted decision, so the list can be newest-first. */
  ts: string
  /** The episode the worker has been asked to move it to and has not yet. */
  movingTo: string | null
}
