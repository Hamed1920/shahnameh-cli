/**
 * The Upscale button on Review, as the page shows it: rebuilt from what the panel asked
 * (JOB_REQUESTS.jsonl), what the worker answered (JOB_REQUEST_RESULTS.jsonl) and the queue.
 * Pure; getUpscales in lib/store.ts reads the files. The worker's side is worker/lib/upscale.mjs.
 */

import { amountOf, type Amount } from './money.ts'

export interface UpscaleView {
  /** The price request this stands on. */
  priceId: string
  state: 'pricing' | 'priced' | 'refused' | 'sending' | 'queued' | 'generating' | 'done' | 'failed'
  /** Credits in CLI mode, dollars in API mode: what it was priced in is what it is paid in. */
  price: Amount | null
  /** Why it was refused, failed, or is waiting. */
  reason: string | null
}

export const upscaleKey = (hfJobId: string, take: string) => `${hfJobId}/${take}`

interface Ask { id: string; type: string; hfJobId?: string; take?: string; priceId?: string }
interface Answer { reqId?: string; event: string; credits?: number | null; usd?: number | null; reason?: string | null }
interface Job { jobId: string; upscale?: { priceId: string } }

export function foldUpscales(p: {
  requests: Ask[]
  results: Answer[]
  queue: Job[]
  processed: Set<string>
  generating: Set<string>
  failed: Record<string, { reason?: string }>
  held: Record<string, { reason?: string }>
}): Map<string, UpscaleView> {
  const out = new Map<string, UpscaleView>()
  const answers = new Map<string, Answer[]>()
  for (const e of p.results) if (e.reqId) answers.set(e.reqId, [...(answers.get(e.reqId) ?? []), e])
  for (const ask of p.requests) {
    if (ask.type !== 'upscale.price' || !ask.hfJobId || !ask.take) continue
    const key = upscaleKey(ask.hfJobId, ask.take)
    const before = out.get(key)
    // One under way or finished stands; only a price, a refusal or a failure is replaced by asking again.
    if (before && ['sending', 'queued', 'generating', 'done'].includes(before.state)) continue
    const view = (state: UpscaleView['state'], price: Amount | null, reason: string | null = null) => out.set(key, { priceId: ask.id, state, price, reason })
    const own = answers.get(ask.id) ?? []
    const priced = own.find((e) => e.event === 'upscale.priced')
    const price = priced ? amountOf({ usd: priced.usd, credits: priced.credits }) : null
    // The newest job of it: a Retry from the Queue page is the same upscale again.
    const job = p.queue.filter((q) => q.upscale?.priceId === ask.id).at(-1)
    if (job) {
      const { jobId } = job
      if (p.generating.has(jobId)) view('generating', price)
      else if (!p.processed.has(jobId)) view('queued', price, p.held[jobId]?.reason ?? null)
      else if (p.failed[jobId]) view('failed', price, p.failed[jobId].reason ?? null)
      else view('done', price)
      continue
    }
    const approve = p.requests.filter((r) => r.type === 'upscale.approve' && r.priceId === ask.id).at(-1)
    const refusal = own.find((e) => e.event === 'rejected' || e.event === 'upscale.error')
      ?? (approve && answers.get(approve.id)?.find((e) => e.event === 'rejected'))
    if (refusal) view('refused', null, refusal.reason ?? null)
    else if (approve) view('sending', price)
    else if (priced) view('priced', price)
    else view('pricing', null, own.filter((e) => e.event === 'error').at(-1)?.reason ?? null)
  }
  return out
}

/**
 * A draft that can still be finished is finished, never upscaled: finishing renders it at full quality,
 * upscaling would only enlarge the rough version. The worker refuses the same (draftToFinish, worker/lib/upscale.mjs).
 */
export function finishInstead(p: { stage: string | null; hfDraft: boolean; expiresAt: string | null; finals: number }, now = Date.now()): boolean {
  return p.stage === 'draft' && p.hfDraft && p.finals === 0 && !(p.expiresAt && Date.parse(p.expiresAt) <= now)
}

/**
 * The accepted video a Decided card can upscale, or null when its card has no Upscale box: an enlarged copy,
 * a picture, a take that is not there, or a draft that has its final (that has its own card) or can still be finished.
 */
export function decidedUpscale(e: {
  decision: { verdict: string; candidate: string; hfJobId: string; jobId: string }
  status: string; file: string | null; stage: 'draft' | 'final' | null; upscaled: boolean; finalsMade: number; draftInfo: { hfDraft: boolean; expiresAt: string | null }
}, now = Date.now()): { hfJobId: string; take: string; jobId: string; file: string } | null {
  const take = e.decision.candidate.match(/\/(T\d{2})\.\w+$/)?.[1]
  if (e.decision.verdict !== 'accepted' || e.status !== 'applied' || e.upscaled || !take || !e.file || !/\.(mp4|mov|m4v|webm)$/i.test(e.file)) return null
  if (e.stage === 'draft' && (e.finalsMade > 0 || finishInstead({ stage: e.stage, ...e.draftInfo, finals: 0 }, now))) return null
  return { hfJobId: e.decision.hfJobId, take, jobId: e.decision.jobId, file: e.file }
}

/** Why there is no upscale of this take, or null when there can be one. The worker checks the file itself again. */
export function upscaleProblem(p: { resolution?: string | null; provider: 'cli' | 'api'; byteplusKey: boolean }): string | null {
  if (/^(4k|2160p)$/i.test(p.resolution ?? '')) return 'This video is already 4K.'
  if (p.provider === 'api' && !p.byteplusKey) return 'API mode upscales through BytePlus, and no BytePlus key is set on this computer. Add BYTEPLUS_MEDIAKIT_API_KEY to 10_PANEL/.env.local, then reload.'
  return null
}
