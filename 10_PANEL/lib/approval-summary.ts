/** One human line per proposed action, for the approvals inbox. Pure. */
import { formatAmount, type Amount, type Provider } from './money.ts'

const count = (n: number, one: string) => `${n} ${n === 1 ? one : `${one}s`}`

const money = (a: Amount) => (a.unit === 'credits' ? count(a.value, 'credit') : `${formatAmount(a)} through the Higgsfield API`)

/** The figure an approval was given for: credits in expectedTotal, dollars in expectedTotalUsd, never both. */
export type ApprovedTotal = { expectedTotal: number | null; expectedTotalUsd?: number | null }

export const expectedTotals = (given: Amount | number | null | undefined): ApprovedTotal => {
  // A tab left open from before dollars existed sends a bare number: credits.
  const a: Amount | null | undefined = typeof given === 'number' ? { unit: 'credits', value: given } : given
  return {
  expectedTotal: a?.unit === 'credits' ? Number(a.value) : null,
  ...(a?.unit === 'usd' && { expectedTotalUsd: Number(a.value) }),
  }
}

/**
 * The same figure carried from a stored payload onto the record the worker reads. Losing either one
 * would leave it null, and the worker does not check a price it was not given.
 */
export const carriedTotals = (p: ApprovedTotal): ApprovedTotal => ({
  expectedTotal: p.expectedTotal == null ? null : Number(p.expectedTotal),
  ...(p.expectedTotalUsd != null && { expectedTotalUsd: Number(p.expectedTotalUsd) }),
})

export function batchSummary(b: { batchId: string; name?: string | null; jobs: number; total: Amount | null }): string {
  const name = b.name && b.name !== b.batchId ? ` (${b.name})` : ''
  const price = b.total == null ? 'unpriced' : money(b.total)
  return `Approve batch ${b.batchId}${name}: ${count(b.jobs, 'job')}, ${price}`
}

export function studioApproveSummary(p: { sessionId: string; genId: string; expectedTotal: number | null; expectedTotalUsd?: number | null }): string {
  const price = p.expectedTotalUsd != null ? money({ unit: 'usd', value: p.expectedTotalUsd })
    : p.expectedTotal == null ? 'unpriced' : money({ unit: 'credits', value: p.expectedTotal })
  return `Generate studio try ${p.genId} (session ${p.sessionId}): ${price}`
}

export function studioPickSummary(p: { hfJobId: string; take: string; entity?: string; name?: string }): string {
  const to = p.entity ? `as a look of ${p.entity}` : p.name ? `as new ${p.name}` : 'into the index'
  return `File studio result ${p.hfJobId}/${p.take} ${to}`
}

export function regenerateSummary(p: { jobId: string; decisionId?: string; provider?: Provider }): string {
  return `Regenerate job ${p.jobId}${p.decisionId ? ` (decision ${p.decisionId})` : ''}${p.provider === 'api' ? ', through the Higgsfield API' : ''}`
}

export function finalizeSummary(p: { jobId: string; resolution?: string; provider?: Provider }): string {
  return `Make the ${p.resolution === '4k' ? '4K' : p.resolution ?? '1080p'} final of draft ${p.jobId}${p.provider === 'api' ? ' through the Higgsfield API' : ''} (not an upscale)`
}
