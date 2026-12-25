import fs from 'node:fs/promises'
import path from 'node:path'
import { MACHINE } from '../worker/lib/machine.mjs'
import { currentProvider } from '../worker/lib/provider-setting.mjs'
import type { Provider } from './money'
import { projectsDir, type Project } from './projects.ts'
import type { JobRequest } from './types'

/**
 * The panel's side of JOB_REQUESTS.jsonl: ids and one serialised append.
 * Server-only and not a 'use server' module: appending must never become a
 * callable endpoint of its own. The worker (worker/lib/job-requests.mjs) is
 * the only thing that acts on a line written here.
 */

export function newRequestId(): string {
  return `jr_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`
}

export function newBatchId(): string {
  const stamp = new Date().toISOString().slice(0, 10).replace(/-/g, '')
  return `B-${stamp}-${Math.random().toString(36).slice(2, 5).toUpperCase()}`
}

/**
 * The CLI / API switch as it stands on this machine. The folder is named here
 * rather than left to provider-setting.mjs to work out from its own location,
 * which a bundled server cannot be relied on for.
 */
export const panelProvider = (): Provider => currentProvider(projectsDir()) as Provider

/**
 * A page opened in one mode and submitted in the other would spend in a way its
 * prices never showed. A form that sends back the provider it was showing is
 * refused here when the switch has moved since. Sending nothing is allowed: the
 * record is stamped from the switch either way, never from the browser.
 * Returns what to tell the person, or null when it is safe to go on.
 */
export function providerMismatch(shown: unknown, now: Provider = panelProvider()): string | null {
  if (shown === undefined || shown === null || shown === '') return null
  if (shown === now) return null
  return `This computer now generates through ${now === 'api' ? 'the API' : 'the CLI'}, not what this page was showing. Reload the page, check the prices and try again.`
}

/**
 * The same for a request that waited in the approvals inbox: it is stamped when it is approved, so it
 * may only go ahead through what it was asked for with. No provider on it means the CLI.
 */
export function proposalMoved(asked: unknown, now: Provider = panelProvider()): string | null {
  const was = asked === 'api' ? 'api' : 'cli'
  if (was === now) return null
  const name = (p: Provider) => (p === 'api' ? 'the API' : 'the CLI')
  return `This was asked for through ${name(was)}, and this computer now generates through ${name(now)}. Switch back and ask for it again, or ask for it again as it is.`
}

// One append at a time within this process: a batch line can run to hundreds
// of kilobytes, and two tabs submitting at once must not interleave.
let tail: Promise<void> = Promise.resolve()

export function appendJobRequest({ P }: Project, record: JobRequest): Promise<void> {
  // Read when asked, not when the queued write gets its turn.
  const provider = panelProvider()
  const run = tail.then(async () => {
    await fs.mkdir(path.dirname(P.jobRequests), { recursive: true })
    // The machine that asked: only its worker acts on this line (worker/lib/machine.mjs).
    // The provider after the record, so nothing carried in from a browser survives: the worker
    // follows this stamp and never reads the switch.
    await fs.appendFile(P.jobRequests, JSON.stringify({ ...record, provider, machine: MACHINE }) + '\n', 'utf8')
  })
  tail = run.catch(() => {})
  return run
}
