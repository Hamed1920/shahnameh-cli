'use server'

import { gateMode } from '@/lib/actor'
import { finalizeSummary, regenerateSummary } from '@/lib/approval-summary'
import { doRequestFinalize } from '@/lib/exec/finalize'
import { doRequestRegenerate } from '@/lib/exec/regen'
import { formToFields } from '@/lib/form-payload'
import { panelProvider, providerMismatch } from '@/lib/job-requests'
import { proposeApproval } from '@/lib/propose'

/**
 * Regenerate an accepted take: one append to JOB_REQUESTS.jsonl, plus any
 * images added in the dialog dropped raw into 09_OUTPUT/_uploads/<request id>/
 * for the worker to file (the same exception Review and References use). The
 * dialog may change the prompt, references, model, first render, look, aspect
 * ratio, duration and sound; the worker re-queues the job with those
 * overrides as a new attempt, and the result comes back to Review like any
 * other take. Everything is checked here so a mistake shows in the dialog;
 * the worker checks the references again before it queues anything.
 */
export async function requestRegenerate(formData: FormData): Promise<{ ok: boolean; error?: string; pending?: boolean; message?: string }> {
  const project = String(formData.get('project') ?? '')
  const g = await gateMode(project, 'regen.spend')
  if (!g.ok) return { ok: false, error: g.error }
  // One click spends, so a page showing the other provider's price is refused, sent on or proposed.
  const moved = providerMismatch(formData.get('shownProvider'))
  if (moved) return { ok: false, error: moved }
  if (g.mode === 'propose') {
    // Images added in the dialog cannot be stored with a request, so those are not routable yet.
    const fields = formToFields(formData)
    if (!fields) return { ok: false, error: 'Images added to a regeneration cannot be sent for approval yet. Remove them, or ask Hamed.' }
    const summary = regenerateSummary({ jobId: String(formData.get('jobId') ?? ''), decisionId: String(formData.get('decisionId') ?? '') || undefined, provider: panelProvider() })
    return proposeApproval(project, 'regen.spend', summary, { fields, provider: panelProvider() }, g.actor)
  }
  return doRequestRegenerate(project, formData, g.actor)
}

/**
 * Send an earlier draft take to 1080p: one append to JOB_REQUESTS.jsonl. The worker queues the final that
 * accepting the draft would have (finishing the draft itself where it can), prices it like any job and
 * holds it under the spend ceiling. Gated like Regenerate, since it spends.
 */
export async function requestFinalize(formData: FormData): Promise<{ ok: boolean; error?: string; pending?: boolean; message?: string }> {
  const project = String(formData.get('project') ?? '')
  const jobId = String(formData.get('jobId') ?? '').trim()
  const decisionId = String(formData.get('decisionId') ?? '').trim()
  const attemptNumber = Number(formData.get('attemptNumber')) || undefined
  const again = formData.get('again') === '1'
  const resolution = String(formData.get('resolution') ?? '') || undefined
  const g = await gateMode(project, 'regen.spend')
  if (!g.ok) return { ok: false, error: g.error }
  const moved = providerMismatch(formData.get('shownProvider'))
  if (moved) return { ok: false, error: moved }
  if (g.mode === 'propose') return proposeApproval(project, 'regen.spend', finalizeSummary({ jobId, resolution, provider: panelProvider() }), { op: 'finalize', provider: panelProvider(), jobId, decisionId, attemptNumber, again, resolution }, g.actor)
  return doRequestFinalize(project, jobId, decisionId, g.actor, { attemptNumber, again, resolution })
}
