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
