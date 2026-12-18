'use client'

import { useState } from 'react'
import { ArrowRight, Coins, Sparkles, X } from 'lucide-react'
import { requestFinalize } from '@/app/[project]/decided/actions'
import { useProject } from '@/components/project-context'
import { useToast } from '@/components/toast'
import { Button } from '@/components/ui/button'
import { Badge } from '@/components/ui/text'
import { finalLabel, makeAnotherLabel } from '@/lib/finalize'
import type { FinalOf } from '@/lib/types'

/** Ask the worker to send a draft to 1080p; the toast says whether it was queued or is waiting for approval. */
function useSendFinal(jobId: string, decisionId: string, resolution: string, made: number, attemptNumber: number | null, onSent?: (f: FinalOf) => void) {
  const project = useProject()
  const toaster = useToast()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  async function send() {
    setBusy(true)
    setError(null)
    const fd = new FormData()
    fd.set('project', project.slug)
    fd.set('jobId', jobId)
    fd.set('decisionId', decisionId)
    if (attemptNumber) fd.set('attemptNumber', String(attemptNumber))
    // Pressing a button that says "another" is the confirmation the worker asks for when one is still on its way.
    if (made > 0) fd.set('again', '1')
    const r = await requestFinalize(fd).catch((e: Error) => ({ ok: false, error: e.message }))
    setBusy(false)
    if (!r.ok) { setError(r.error ?? 'Could not send that.'); return false }
    toaster.show({ tone: 'good', title: 'pending' in r && r.pending ? 'Sent to Hamed for approval' : `Sent to ${resolution}` })
    onSent?.({ jobId: null, state: 'requested', version: made + 1 })
    return true
  }
  return { busy, error, send }
}

const priceText = (credits: number | null) => (credits != null ? `≈ ${credits} credits` : 'priced by the worker before it runs')

/**
 * Send an earlier draft take to 1080p (Decided page). One click is the approval, as with Regenerate: the
 * worker prices it and holds it under the spend ceiling. The draft is finished as itself where the model
 * allows, else generated again from its exact prompt and images.
 */
export function FinalizeButton({ jobId, decisionId, credits, made = 0, resolution = '1080p' }: {
  jobId: string
  decisionId: string
  credits: number | null
  /** 1080p versions of this draft that exist already. */
  made?: number
  resolution?: string
}) {
  const [sent, setSent] = useState(false)
  const { busy, error, send } = useSendFinal(jobId, decisionId, resolution, made, null, () => setSent(true))
  return (
    <div className="flex flex-wrap items-center gap-2.5">
      <Button type="button" size="sm" tone="outline" pending={busy} pendingLabel="Sending" disabled={sent} onClick={send}>
        <Sparkles aria-hidden className="size-3.5" /> {sent ? `Sent to ${resolution}` : made > 0 ? `Make another ${resolution} (${made} already made)` : `Send to ${resolution}`}
      </Button>
      {!sent && (
        <span className="flex items-center gap-1.5 text-xs text-faint">
          <Coins aria-hidden className="size-3.5" />
          {priceText(credits)}
        </span>
      )}
      {error && <span className="text-xs text-bad" dir="auto">{error}</span>}
    </div>
  )
}

/** The attempt chosen for 1080p on Review, until it is confirmed or dropped. */
export interface FinalPick { number: number; jobId: string; decisionId: string; credits: number | null; /** 1080p versions of this attempt that exist already. */ made: number }

/**
 * "Attempt 6 selected -> will be generated at 1080p": the unmistakable statement of what Confirm does,
 * on Review next to the video and again next to Accept.
 */
export function FinalPickBanner({ pick, resolution = '1080p', onCancel, onSent, compact = false }: {
  pick: FinalPick
  resolution?: string
  onCancel: () => void
  onSent: (jobId: string, f: FinalOf) => void
  compact?: boolean
}) {
  const { busy, error, send } = useSendFinal(pick.jobId, pick.decisionId, resolution, pick.made, pick.number, (f) => onSent(pick.jobId, f))
  return (
    <div className="space-y-2 rounded-lg border border-accent/50 bg-accent/[0.08] px-3.5 py-2.5 text-[13px]" role="status">
      <p className="flex flex-wrap items-center gap-2 text-fg">
        <Badge tone="accent">attempt {pick.number} selected</Badge>
        <ArrowRight aria-hidden className="size-3.5 text-muted" />
        <span>will be generated at {resolution} v{pick.made + 1} · {priceText(pick.credits)}</span>
      </p>
      {!compact && (
        <div className="flex flex-wrap items-center gap-2">
          <Button type="button" size="sm" tone="accent" pending={busy} pendingLabel="Sending" onClick={send}>
            <Sparkles aria-hidden className="size-3.5" /> Confirm: {makeAnotherLabel(pick.number, pick.made, resolution)} {pick.credits != null ? `· ~${pick.credits} credits` : ''}
          </Button>
          <Button type="button" size="sm" tone="ghost" onClick={onCancel}>
            <X aria-hidden className="size-3.5" /> Cancel
          </Button>
          <span className="text-xs text-faint">Independent of Accept or Deny on the take on screen.</span>
        </div>
      )}
      {error && <p className="text-xs text-bad" dir="auto">{error}</p>}
    </div>
  )
}

/** "1080p v2 generating · job" on an attempt that has its own 1080p. */
export function FinalBadge({ final, resolution = '1080p' }: { final: FinalOf; resolution?: string }) {
  const tone = final.state === 'failed' ? 'bad' : final.state === 'done' ? 'good' : 'accent'
  return (
    <Badge tone={tone} >
      {finalLabel(final, resolution)}{final.jobId ? ` · ${final.jobId}` : ''}
    </Badge>
  )
}

/**
 * The one statement, in the Verdict panel, of which attempt goes to 1080p. Three states: this attempt only
 * (Accept makes it the 1080p), another attempt selected but not yet sent, another attempt sent. When Accept
 * would ALSO generate this attempt, it says so with the total.
 */
export function FinalTarget({ thisNumber, thisCredits, thisMade = 0, queuesThis, pick, other, resolution = '1080p', onCancel, onSent }: {
  thisNumber: number
  thisCredits: number | null
  /** 1080p versions of this attempt that exist already. */
  thisMade?: number
  /** Accepting this attempt will generate its own 1080p (the finish tick is on). */
  queuesThis: boolean
  /** Another attempt selected on this page and not sent yet. */
  pick: FinalPick | null
  /** Another attempt whose 1080p is sent (just now, or earlier). */
  other: { number: number; jobId: string | null; state: FinalOf['state']; version: number } | null
  resolution?: string
  onCancel: () => void
  onSent: (jobId: string, f: FinalOf) => void
}) {
  const { busy, error, send } = useSendFinal(pick?.jobId ?? '', pick?.decisionId ?? '', resolution, pick?.made ?? 0, pick?.number ?? null, (f) => pick && onSent(pick.jobId, f))
  const otherNumber = other?.number ?? pick?.number ?? null
  const otherCredits = pick?.credits ?? thisCredits
  const total = otherCredits != null && thisCredits != null ? otherCredits + thisCredits : null
  return (
    <div className="space-y-2 rounded-lg border border-accent/50 bg-accent/[0.08] px-3.5 py-2.5 text-[13px] leading-relaxed text-fg" role="status">
      <p className="eyebrow text-accent">{resolution} target</p>
      {pick ? (
        <>
          <p><strong>NOT SENT YET.</strong> Attempt {pick.number} will be sent to {resolution} (v{pick.made + 1}{pick.made > 0 ? `, ${pick.made} already made` : ''}) only after you press Confirm ({priceText(pick.credits)}).{queuesThis ? '' : ` Accepting attempt ${thisNumber} queues no ${resolution}.`}</p>
          <div className="flex flex-wrap items-center gap-2">
            <Button type="button" size="sm" tone="accent" pending={busy} pendingLabel="Sending" onClick={send}>
              <Sparkles aria-hidden className="size-3.5" /> Confirm: {makeAnotherLabel(pick.number, pick.made, resolution)}
            </Button>
            <Button type="button" size="sm" tone="ghost" onClick={onCancel}><X aria-hidden className="size-3.5" /> Cancel</Button>
          </div>
        </>
      ) : other ? (
        <p>
          Attempt {other.number} → {resolution} v{other.version}: <strong>{other.state}</strong>{other.jobId ? ` (${other.jobId})` : ''}.{' '}
          {queuesThis ? '' : `Only this attempt is generated at ${resolution}.`}
        </p>
      ) : (
        <p>Accepting makes attempt {thisNumber} the {resolution} ({priceText(thisCredits)}). Nothing else is generated.</p>
      )}
      {thisMade > 0 && queuesThis && (
        <p className="rounded border border-bad/40 bg-bad/10 px-2.5 py-1.5 text-bad">
          Attempt {thisNumber} already has a {resolution} ({thisMade} made); accepting will generate another.
        </p>
      )}
      {otherNumber !== null && queuesThis && (
        <p className="rounded border border-bad/40 bg-bad/10 px-2.5 py-1.5 text-bad">
          Warning: 2 generations at {resolution}, {total != null ? `~${total} credits` : 'two prices'}: attempt {otherNumber} and attempt {thisNumber}. Untick the finish box to send only attempt {otherNumber}.
        </p>
      )}
      {error && <p className="text-xs text-bad" dir="auto">{error}</p>}
    </div>
  )
}

/** Every version of an attempt's 1080p, one badge each: which attempt they belong to is the row they sit on. */
export function FinalBadges({ finals, resolution = '1080p' }: { finals: FinalOf[]; resolution?: string }) {
  return <>{finals.map((f) => <FinalBadge key={`${f.version}-${f.jobId}`} final={f} resolution={resolution} />)}</>
}
