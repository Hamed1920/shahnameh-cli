import { formatAmount, roundUsd, type Amount, type Provider } from './money.ts'

/**
 * Can this earlier take be sent to 1080p? A draft that generated and whose record is still there. It may be
 * sent any number of times: every 1080p of it is a version (v1, v2...). The worker checks the
 * same again before it queues anything (`finalizeProblem`, worker/lib/job-requests.mjs).
 */
export function finalizeProblem(p: {
  stage: 'draft' | 'final' | null
  hasSidecar: boolean
}): string | null {
  if (p.stage !== 'draft') return 'Only a draft take can be sent to 1080p.'
  if (!p.hasSidecar) return 'The record of what this draft was sent is missing, so it cannot be repeated exactly.'
  return null
}

/** How an attempt's own 1080p reads on its chip and in the history: "1080p queued", "1080p done"... */
export function finalLabel(f: { state: 'requested' | 'queued' | 'generating' | 'done' | 'failed'; version?: number }, resolution = '1080p'): string {
  return `${resolution}${f.version ? ` v${f.version}` : ''} ${f.state}`
}

/** "1080p v1 done, v2 generating": every version of an attempt's 1080p on one line. Empty when it has none. */
export function finalsSummary(finals: { state: 'requested' | 'queued' | 'generating' | 'done' | 'failed'; version: number }[], resolution = '1080p'): string {
  if (finals.length === 0) return ''
  return `${resolution} ${finals.map((f) => `v${f.version} ${f.state}`).join(', ')}`
}

/** "Make another 1080p of attempt 6 (2 already made)": what the confirm button says when there are versions already. */
export function makeAnotherLabel(attemptNumber: number, made: number, resolution = '1080p'): string {
  return made > 0 ? `Make another ${resolution} of attempt ${attemptNumber} (${made} already made)` : `Send attempt ${attemptNumber} to ${resolution}`
}

/**
 * The line near Accept when the plan already has a 1080p of another attempt: accepting this one adds a
 * second. Null when no other attempt has one.
 */
export function otherFinalNote(thisNumber: number, finals: { number: number; jobId: string | null; state: string }[], resolution = '1080p'): string | null {
  const others = finals.filter((f) => f.number !== thisNumber)
  if (others.length === 0) return null
  const list = others.map((f) => `attempt ${f.number} (${f.state}${f.jobId ? `, ${f.jobId}` : ''})`).join('; ')
  return `A ${resolution} of ${list} already exists from this plan. Accepting attempt ${thisNumber} queues another.`
}

/*
 * Money and provider words for the panel. Here rather than in a module of their own
 * because the 1080p buttons need them in the browser and this file is pure. A record
 * says what it was made with; the switch (currentProvider) only decides what the next
 * click will use.
 */

/** A record's provider as the panel shows it. No stamp is the CLI. */
export const recordProvider = (r: { provider?: string | null } | null | undefined): Provider => (r?.provider === 'api' ? 'api' : 'cli')

/** Credits as the panel has always written them, dollars as formatAmount does. */
export const priceText = (a: Amount): string => (a.unit === 'credits' ? `${a.value} credits` : formatAmount(a))

export const estimateText = (a: Amount | null): string => (a ? `≈ ${priceText(a)}` : 'priced by the worker before it runs')

/**
 * A sum over mixed history. With no dollars in it, it reads exactly as before
 * (`credits` is the page's own way of writing them); with both, both, never added.
 */
export function totalsText(t: { credits: number; usd: number }, credits: (n: number) => string = (n) => `${n.toLocaleString('en-US')} credits`, unit = true): string {
  if (!t.usd) return credits(t.credits)
  const usd = formatAmount({ unit: 'usd', value: roundUsd(t.usd) })
  if (!t.credits) return usd
  return `${credits(t.credits)}${unit ? '' : ' credits'} + ${usd}`
}

/** The two amounts a confirm button would buy together, or null when they cannot be added. */
export function addAmounts(a: Amount | null, b: Amount | null): Amount | null {
  if (!a || !b || a.unit !== b.unit) return null
  return { unit: a.unit, value: a.unit === 'usd' ? roundUsd(a.value + b.value) : a.value + b.value }
}

/**
 * Why a 1080p of this draft is a new generation because of how it is made, or null
 * when both the draft and the 1080p go through the CLI (the only way a draft itself
 * can be finished). `next` is the switch as it stands, `draft` the draft's own record.
 */
export function newGenerationNote(next: Provider, draft: Provider): string | null {
  if (next === 'api') return 'The 1080p runs through the Higgsfield API: it is a new generation and may differ from the draft.'
  if (draft === 'api') return 'This draft was made through the Higgsfield API, so the 1080p is a new generation and may differ from it.'
  return null
}

/** What a Retry has to say when it will not run the way it did: null when it will. */
export function retryNote(made: Provider, next: Provider, modelWhy: string | null = null): string | null {
  if (modelWhy) return `${modelWhy}.`
  if (made === next) return null
  return next === 'api'
    ? 'Made through the CLI; a retry now runs through the Higgsfield API and is paid in dollars.'
    : 'Made through the Higgsfield API; a retry now runs through the CLI and is paid in credits.'
}

/** The activity line for a priced batch. Credits are written as they always were ("1 credits" included). */
export const batchPricedTitle = (a: Amount | null): string =>
  `Batch priced: ${!a ? 'no total' : a.unit === 'credits' ? `${a.value.toLocaleString('en-GB')} credits` : formatAmount(a)}`

/** Each provider's last real price per priceKey. Oldest first in, so the latest wins; the two never mix. */
export function foldPrices(rows: { at: string; key: string; amount: Amount }[], provider: Provider): Map<string, Amount> {
  const want = provider === 'api' ? 'usd' : 'credits'
  const out = new Map<string, Amount>()
  for (const r of [...rows].sort((a, b) => a.at.localeCompare(b.at))) if (r.amount.unit === want) out.set(r.key, r.amount)
  return out
}

/** worker/config.json as it applies to one provider. The CLI's is the file as it is. */
export function providerConfig(cfg: Record<string, unknown>, provider: Provider): Record<string, unknown> {
  if (provider !== 'api') return cfg
  const api = (cfg.api ?? {}) as Record<string, unknown>
  return {
    ...cfg,
    pinnedModels: api.pinnedModels ?? [],
    defaultVideoModel: api.defaultVideoModel ?? 'seedance_2_5',
    defaultImageModel: api.defaultImageModel ?? 'grok_image_2_0',
  }
}

const limit = (v: unknown): boolean => typeof v === 'number' && Number.isFinite(v) && v > 0

/** What to tell people while the API has no dollar limits (the worker holds every API job then). Null once both are set. */
export function apiLimitsNotice(cfg: Record<string, unknown>): string | null {
  const api = (cfg.api ?? {}) as Record<string, unknown>
  if (limit(api.perJobCostCeilingUsd) && limit(api.costCeilingUsd)) return null
  return 'No dollar limits are set for the Higgsfield API yet. Anything sent through it is priced and then waits: nothing is generated or charged until whoever looks after this computer sets a limit per job and a total limit (api.perJobCostCeilingUsd and api.costCeilingUsd in worker/config.json).'
}
