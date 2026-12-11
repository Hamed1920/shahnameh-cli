import type { ReviewDecision } from './types'

/**
 * The review log read forward. A 'reopened' line puts a discarded take back on
 * Review (worker/lib/promote.mjs reopen): it cancels the decisions before it on
 * that take and is not itself a decision. The log keeps every line; every page
 * sees only what stands.
 */
export function foldReopened<T extends Pick<ReviewDecision, 'candidate'> & { verdict: string }>(log: T[]): T[] {
  const out: T[] = []
  for (const d of log) {
    if (d.verdict === 'reopened') {
      for (let i = out.length - 1; i >= 0; i--) if (out[i].candidate === d.candidate) out.splice(i, 1)
      continue
    }
    out.push(d)
  }
  return out
}
