import type { Actor } from '@/lib/actor-core'
import { whoStamp } from '@/lib/actor'
import { finalizeProblem } from '@/lib/finalize'
import { appendJobRequest, newRequestId } from '@/lib/job-requests'
import { requireProject } from '@/lib/projects'
import { revalidateProject } from '@/lib/revalidate'
import { getQueue } from '@/lib/store'

/**
 * "Send to 1080p" on an earlier draft take: one append to JOB_REQUESTS.jsonl. The worker queues the final
 * the draft's approval would have (finishing the draft itself where the model allows), prices it, and holds
 * it under the spend ceiling like any job. A draft can be sent again and again: each is another version
 * (v1, v2...), priced and spent separately, so "another" is asked for explicitly (`again`). Checked here so a mistake shows on the card; the worker checks
 * again, including that the draft's record is still there.
 */
export async function doRequestFinalize(project: string, jobId: string, decisionId: string, actor: Actor, extra: { attemptNumber?: number; again?: boolean } = {}): Promise<{ ok: boolean; error?: string }> {
  const pr = await requireProject(project)
  if (!jobId) return { ok: false, error: 'Missing job.' }
  const queue = (await getQueue(pr)) as { jobId: string; parentJobId?: string | null; stage?: 'draft' | 'final' | null }[]
  const src = queue.find((q) => q.jobId === jobId)
  if (!src) return { ok: false, error: 'That job is not in the queue file.' }
  const why = finalizeProblem({
    stage: src.stage ?? null,
    hasSidecar: true,
  })
  if (why) return { ok: false, error: why }
  try {
    await appendJobRequest(pr, { id: newRequestId(), ts: new Date().toISOString(), ...whoStamp(actor), type: 'finalize', jobId, ...(decisionId && { decisionId }), ...(extra.attemptNumber && { attemptNumber: extra.attemptNumber }), ...(extra.again && { again: true }) })
  } catch (e) {
    return { ok: false, error: `Could not save the request: ${(e as Error).message}` }
  }
  revalidateProject(pr.slug)
  return { ok: true }
}
