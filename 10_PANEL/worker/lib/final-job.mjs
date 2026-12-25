import { finishesDraft } from './model-schema.mjs'
import { providerOf } from './provider-setting.mjs'

/**
 * The queue record that renders an approved draft at final resolution. Same prompt, same references,
 * same variant: the only thing that changes is quality. Where Higgsfield allows it the draft itself is
 * finished (`draftJobId`, no new generation); otherwise a new generation is sent the draft's exact text and
 * images (`sentPrompt`, `sentRefs`). Used when a draft is accepted (worker.mjs) and when someone sends an
 * earlier draft to 1080p later (the `finalize` request, job-requests.mjs).
 *
 * `params` is the draft's parameters with the sound choice applied; the final resolution goes on top.
 * `provider` is the one of whatever asked for this 1080p (the decision, or the `finalize` request),
 * which need not be the one that made the draft.
 */
export function buildFinalJob({ jobId, decision, sidecar, refs, entry, cfg, params, finalRes, target, enqueuedBy, now = new Date(), version = 1, fromAttempt = null, noConvert = false, provider = providerOf(decision) }) {
  if (!provider) throw new Error(`unknown provider '${decision?.provider}'`)
  const fd = finishesDraft({ decision, sidecar, refs, entry, cfg })
  // A Higgsfield draft can be finished once: every later 1080p of it is a new generation from its exact prompt.
  const convert = noConvert ? false : fd.convert
  const reuse = fd.reuse
  const record = {
    jobId,
    parentJobId: sidecar.jobId,
    attempt: sidecar.attempt ?? 1,
    stage: 'final',
    provider,
    target,
    variant: sidecar.variant,
    model: sidecar.model,
    prompt: sidecar.basePrompt ?? sidecar.prompt,
    basePrompt: sidecar.basePrompt ?? sidecar.prompt,
    params: { ...params, ...(finalRes && { resolution: finalRes }) },
    ...(reuse && { sentPrompt: sidecar.prompt }),
    ...(convert && { draftJobId: sidecar.hfJobId }),
    refs: reuse ? sidecar.sentRefs : (refs ?? sidecar.refs ?? []),
    revisionNotes: sidecar.revisionNotes ?? [],
    label: sidecar.label ?? null,
    enqueuedAt: now.toISOString(),
    enqueuedBy,
    // Which attempt of the plan this 1080p belongs to, and which version of it: for the Queue and Decided pages.
    finalVersion: version,
    ...(fromAttempt != null && { fromAttempt }),
  }
  return { record, convert, reuse }
}

/** Does accepting this draft queue a 1080p? Not when the reviewer said another attempt is the one going to 1080p (`noFinal`). `convert: false` is not this: it asks for a new 1080p from scratch. */
export function shouldQueueFinal(decision) {
  return decision?.noFinal !== true
}
