import type { Actor } from '@/lib/actor-core'
import { whoStamp } from '@/lib/actor'
import { carriedTotals, type ApprovedTotal } from '@/lib/approval-summary'
import { appendJobRequest, newRequestId } from '@/lib/job-requests'
import { requireProject } from '@/lib/projects'
import { revalidateProject } from '@/lib/revalidate'

/** The priced Upscale button, clicked: one append. The worker refuses if the price is not the one shown. */
export async function doApproveUpscale(project: string, p: { priceId: string } & ApprovedTotal, actor: Actor): Promise<{ ok: boolean; error?: string }> {
  const pr = await requireProject(project)
  if (!/^jr_[a-z0-9]{4,40}$/.test(p.priceId) || !Number.isFinite(p.expectedTotalUsd ?? p.expectedTotal)) return { ok: false, error: 'Bad upscale.' }
  try {
    await appendJobRequest(pr, { id: newRequestId(), ts: new Date().toISOString(), ...whoStamp(actor), type: 'upscale.approve', priceId: p.priceId, ...carriedTotals(p) })
  } catch (e) {
    return { ok: false, error: `Could not save the request: ${(e as Error).message}` }
  }
  revalidateProject(pr.slug)
  return { ok: true }
}
