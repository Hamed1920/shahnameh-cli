'use server'

import { gate, gateMode, whoStamp } from '@/lib/actor'
import { expectedTotals } from '@/lib/approval-summary'
import { doApproveUpscale } from '@/lib/exec/upscale'
import { appendJobRequest, newRequestId, panelProvider, providerMismatch } from '@/lib/job-requests'
import { formatAmount, type Amount } from '@/lib/money'
import { getDecidedEntries } from '@/lib/decided'
import { requireProject } from '@/lib/projects'
import { proposeApproval } from '@/lib/propose'
import { revalidateProject } from '@/lib/revalidate'
import { decidedUpscale, UPSCALE_TOOLS, type UpscaleTool } from '@/lib/upscale'

/**
 * The Upscale button on Review and Decided, in two clicks: what it costs, then yes. Each is one append to
 * JOB_REQUESTS.jsonl; the worker prices it (free) and, once approved, sends the video itself to
 * the upscaler (worker/lib/upscale.mjs). Nothing is generated from a prompt.
 */

export async function priceUpscale(project: string, hfJobId: string, take: string, shown: string, tool: UpscaleTool, decisionId?: string): Promise<{ ok: boolean; error?: string; priceId?: string }> {
  const g = await gate(project, 'studio.price')
  if (!g.ok) return { ok: false, error: g.error }
  const moved = providerMismatch(shown)
  if (moved) return { ok: false, error: moved }
  if (!/^[A-Za-z0-9_-]{4,80}$/.test(hfJobId) || !/^T\d{2}$/.test(take)) return { ok: false, error: 'Bad take.' }
  if (!UPSCALE_TOOLS.some((t) => t.id === tool)) return { ok: false, error: 'Bad upscaler.' }
  const pr = await requireProject(project)
  // An accepted take is filed somewhere else by now. Where is worked out here, never taken from the page.
  let filed: { jobId: string; file: string } | null = null
  if (decisionId !== undefined) {
    const entry = (await getDecidedEntries(pr)).find((e) => e.decision.id === decisionId)
    const found = entry && decidedUpscale(entry)
    if (!found || found.hfJobId !== hfJobId || found.take !== take) return { ok: false, error: 'This video cannot be upscaled from here any more. Reload the page.' }
    filed = { jobId: found.jobId, file: found.file }
  }
  const id = newRequestId()
  try {
    await appendJobRequest(pr, { id, ts: new Date().toISOString(), ...whoStamp(g.actor), type: 'upscale.price', hfJobId, take, tool, ...filed })
  } catch (e) {
    return { ok: false, error: `Could not save the request: ${(e as Error).message}` }
  }
  revalidateProject(pr.slug)
  return { ok: true, priceId: id }
}

export async function approveUpscale(project: string, priceId: string, price: Amount, shown: string): Promise<{ ok: boolean; error?: string; pending?: boolean }> {
  const g = await gateMode(project, 'regen.spend')
  if (!g.ok) return { ok: false, error: g.error }
  const moved = providerMismatch(shown)
  if (moved) return { ok: false, error: moved }
  if (g.mode === 'propose') {
    return proposeApproval(project, 'regen.spend', `Upscale a take to 4k for ${formatAmount(price)}`, { op: 'upscale', provider: panelProvider(), priceId, ...expectedTotals(price) }, g.actor)
  }
  return doApproveUpscale(project, { priceId, ...expectedTotals(price) }, g.actor)
}
