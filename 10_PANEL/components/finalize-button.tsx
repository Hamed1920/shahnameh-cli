'use client'

import { useState } from 'react'
import { ArrowRight, Clapperboard, Coins, Sparkles, X } from 'lucide-react'
import { requestFinalize } from '@/app/[project]/decided/actions'
import { useShownProvider } from '@/components/catalog-sync'
import { useProject } from '@/components/project-context'
import { useToast } from '@/components/toast'
import { Button } from '@/components/ui/button'
import { Segmented } from '@/components/ui/segmented'
import { Badge } from '@/components/ui/text'
import { addAmounts, draftDeadline, estimateText, finalLabel, makeFinalLabel, newGenerationNote, priceText, sizeText, type DraftInfo } from '@/lib/finalize'
import type { Amount, Provider } from '@/lib/money'
import type { FinalOf } from '@/lib/types'

/** Ask the worker to send a draft to 1080p; the toast says whether it was queued or is waiting for approval. */
function useSendFinal(jobId: string, decisionId: string, resolution: string, made: number, attemptNumber: number | null, onSent?: (f: FinalOf) => void) {
  const project = useProject()
  const shown = useShownProvider()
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
    // Refused if the switch moved since this page showed its price (lib/job-requests.ts).
    fd.set('shownProvider', shown)
    if (resolution) fd.set('resolution', resolution)
    if (attemptNumber) fd.set('attemptNumber', String(attemptNumber))
    // Pressing a button that says "another" is the confirmation the worker asks for when one is still on its way.
    if (made > 0) fd.set('again', '1')
    const r = await requestFinalize(fd).catch((e: Error) => ({ ok: false, error: e.message }))
    setBusy(false)
    if (!r.ok) { setError(r.error ?? 'Could not send that.'); return false }
    toaster.show({ tone: 'good', title: 'pending' in r && r.pending ? 'Sent to Hamed for approval' : `${sizeText(resolution)} final requested` })
    onSent?.({ jobId: null, state: 'requested', version: made + 1, resolution })
    return true
  }
  return { busy, error, send }
}

/**
 * Send an earlier draft take to 1080p (Decided page). One click is the approval, as with Regenerate: the
 * worker prices it and holds it under the spend ceiling. The draft is finished as itself where the model
 * allows, else generated again from its exact prompt and images, and says so (newGenerationNote).
 */
export function FinalizeButton({ jobId, decisionId, made = 0, choices, draft = 'cli', info = null }: {
  jobId: string
  decisionId: string
  /** What it can render at, the usual one first, each with its price. */
  choices: { resolution: string; cost: Amount | null }[]
  /** What the draft was made with. */
  draft?: Provider
  info?: DraftInfo | null
  /** 1080p versions of this draft that exist already. */
  made?: number
}) {
  const [chosen, setChosen] = useState(choices[0]?.resolution ?? '')
  const { resolution, cost } = choices.find((c) => c.resolution === chosen) ?? choices[0] ?? { resolution: '1080p', cost: null }
  const [sent, setSent] = useState(false)
  const note = newGenerationNote(useShownProvider(), draft, info, made, undefined, resolution)
  const { busy, error, send } = useSendFinal(jobId, decisionId, resolution, made, null, () => setSent(true))
  return (
    <div className="flex flex-wrap items-center gap-2.5">
      {!sent && <FinalResolutionChoice choices={choices.map((c) => c.resolution)} value={resolution} onChange={setChosen} />}
      <Button type="button" size="sm" tone="outline" pending={busy} pendingLabel="Sending" disabled={sent} onClick={send}>
        <FinalIcon finishes={note === null} /> {sent ? `${sizeText(resolution)} final requested` : makeFinalLabel('draft', made, resolution, note === null)}
      </Button>
      {!sent && (
        <span className="flex items-center gap-1.5 text-xs text-faint">
          <Coins aria-hidden className="size-3.5" />
          {estimateText(cost)}
        </span>
      )}
      {!sent && <DraftDeadline draft={draft} info={info} made={made} className="basis-full" />}
      {!sent && note && <p className="basis-full text-xs leading-relaxed text-faint">{note}</p>}
      {error && <span className="text-xs text-bad" dir="auto">{error}</span>}
    </div>
  )
}

/** Finishing a draft and making a new video never share an icon; upscaling has its own (upscale-button.tsx). */
export function FinalIcon({ finishes, className = 'size-3.5' }: { finishes: boolean; className?: string }) {
  const Icon = finishes ? Clapperboard : Sparkles
  return <Icon aria-hidden className={className} />
}

/** 1080p or 4k, where the model has both. Nothing when there is no choice. */
export function FinalResolutionChoice({ choices, value, onChange }: { choices: string[]; value: string; onChange: (resolution: string) => void }) {
  if (choices.length < 2) return null
  return <Segmented aria-label="Final resolution" value={value} onChange={onChange} options={choices.map((r) => [r, sizeText(r)] as const)} />
}

/** Until when an API draft's 1080p is this very video. Nothing for any other take. */
export function DraftDeadline({ draft, info, made = 0, className }: { draft: Provider; info: DraftInfo | null; made?: number; className?: string }) {
  const d = draftDeadline(draft, info, made)
  if (!d) return null
  // The time left is counted where it is shown, so the server's figure may be a moment older.
  return <p suppressHydrationWarning className={`text-xs leading-relaxed ${d.urgent ? 'text-bad' : 'text-muted'} ${className ?? ''}`}>{d.text}</p>
}

/** The attempt chosen for 1080p on Review, until it is confirmed or dropped. */
export interface FinalPick { number: number; jobId: string; decisionId: string; cost: Amount | null; /** What the draft was made with. */ draft: Provider; info: DraftInfo; /** 1080p versions of this attempt that exist already. */ made: number; /** What the attempt was made from, to price another resolution. */ model?: string; params?: Record<string, unknown> }

/**
 * "Attempt 6 selected -> will be generated at 1080p": the unmistakable statement of what Confirm does,
 * on Review next to the video and again next to Accept.
 */
export function FinalPickBanner({ pick, resolution = '1080p', choices = [], onResolution, onCancel, onSent, compact = false }: {
  pick: FinalPick
  resolution?: string
  /** The resolutions the picked attempt can be sent to. */
  choices?: string[]
  onResolution: (resolution: string) => void
  onCancel: () => void
  onSent: (jobId: string, f: FinalOf) => void
  compact?: boolean
}) {
  const note = newGenerationNote(useShownProvider(), pick.draft, pick.info, pick.made, undefined, resolution)
  const { busy, error, send } = useSendFinal(pick.jobId, pick.decisionId, resolution, pick.made, pick.number, (f) => onSent(pick.jobId, f))
  return (
    <div className="space-y-2 rounded-lg border border-accent/50 bg-accent/[0.08] px-3.5 py-2.5 text-[13px]" role="status">
      <p className="flex flex-wrap items-center gap-2 text-fg">
        <Badge tone="accent">attempt {pick.number} selected</Badge>
        <ArrowRight aria-hidden className="size-3.5 text-muted" />
        <span>{note ? `a new ${sizeText(resolution)} will be made` : `this draft will be finished in ${sizeText(resolution)}`} (v{pick.made + 1}) · {estimateText(pick.cost)}</span>
      </p>
      <DraftDeadline draft={pick.draft} info={pick.info} made={pick.made} />
      {note && <p className="text-xs leading-relaxed text-muted">{note}</p>}
      {!compact && (
        <div className="flex flex-wrap items-center gap-2">
          <FinalResolutionChoice choices={choices} value={resolution} onChange={onResolution} />
          <Button type="button" size="sm" tone="accent" pending={busy} pendingLabel="Sending" onClick={send}>
            <FinalIcon finishes={note === null} /> Confirm: {makeFinalLabel(`attempt ${pick.number}`, pick.made, resolution, note === null)} {pick.cost ? `· ~${priceText(pick.cost)}` : ''}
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
export function FinalTarget({ thisNumber, thisCost, thisDraft = 'cli', thisInfo = null, thisMade = 0, queuesThis, pick, other, resolution: res = '1080p', finishes, onCancel, onSent }: {
  thisNumber: number
  thisCost: Amount | null
  /** What this attempt's draft was made with. */
  thisDraft?: Provider
  thisInfo?: DraftInfo | null
  /** 1080p versions of this attempt that exist already. */
  thisMade?: number
  /** Accepting this attempt will generate its own 1080p (the finish tick is on). */
  queuesThis: boolean
  /** Another attempt selected on this page and not sent yet. */
  pick: FinalPick | null
  /** Another attempt whose 1080p is sent (just now, or earlier). */
  other: { number: number; jobId: string | null; state: FinalOf['state']; version: number; resolution?: string } | null
  resolution?: string
  /** Accepting finishes this very draft; false when it makes a new video. */
  finishes: boolean
  onCancel: () => void
  onSent: (jobId: string, f: FinalOf) => void
}) {
  const next = useShownProvider()
  const resolution = sizeText(res)
  const note = pick ? newGenerationNote(next, pick.draft, pick.info, pick.made, undefined, res) : newGenerationNote(next, thisDraft, thisInfo, thisMade, undefined, res)
  const { busy, error, send } = useSendFinal(pick?.jobId ?? '', pick?.decisionId ?? '', res, pick?.made ?? 0, pick?.number ?? null, (f) => pick && onSent(pick.jobId, f))
  const otherNumber = other?.number ?? pick?.number ?? null
  const total = addAmounts(pick?.cost ?? thisCost, thisCost)
  return (
    <div className="space-y-2 rounded-lg border border-accent/50 bg-accent/[0.08] px-3.5 py-2.5 text-[13px] leading-relaxed text-fg" role="status">
      <p className="eyebrow flex items-center gap-2 text-accent"><FinalIcon finishes={pick ? note === null : finishes} /> {(pick ? note === null : finishes) ? `Finish draft in ${resolution}` : `New ${resolution}`}</p>
      {pick ? (
        <>
          <p><strong>NOT SENT YET.</strong> {note ? `A new ${resolution} is made from attempt ${pick.number}` : `Attempt ${pick.number} is finished in ${resolution}`} (v{pick.made + 1}{pick.made > 0 ? `, ${pick.made} already made` : ''}) only after you press Confirm ({estimateText(pick.cost)}).{queuesThis ? '' : ` Accepting attempt ${thisNumber} queues no ${resolution}.`}</p>
          {note && <p className="text-xs text-muted">{note}</p>}
          <div className="flex flex-wrap items-center gap-2">
            <Button type="button" size="sm" tone="accent" pending={busy} pendingLabel="Sending" onClick={send}>
              <FinalIcon finishes={note === null} /> Confirm: {makeFinalLabel(`attempt ${pick.number}`, pick.made, resolution, note === null)}
            </Button>
            <Button type="button" size="sm" tone="ghost" onClick={onCancel}><X aria-hidden className="size-3.5" /> Cancel</Button>
          </div>
        </>
      ) : other ? (
        <p>
          Attempt {other.number} → {sizeText(other.resolution ?? resolution)} v{other.version}: <strong>{other.state}</strong>{other.jobId ? ` (${other.jobId})` : ''}.{' '}
          {queuesThis ? '' : `Only this attempt is generated at ${resolution}.`}
        </p>
      ) : (
        <p>{finishes
          ? `Accepting has Seedance render this same draft at full quality, so you get the video you approved. This is not an upscale.`
          : `Accepting makes a new video from the same prompt, so it may look different from this draft.${note ? ` ${note}` : ''}`}</p>
      )}
      {thisMade > 0 && queuesThis && (
        <p className="rounded border border-bad/40 bg-bad/10 px-2.5 py-1.5 text-bad">
          Attempt {thisNumber} already has a {resolution} ({thisMade} made); accepting will generate another.
        </p>
      )}
      {otherNumber !== null && queuesThis && (
        <p className="rounded border border-bad/40 bg-bad/10 px-2.5 py-1.5 text-bad">
          Warning: 2 generations at {resolution}, {total ? `~${priceText(total)}` : 'two prices'}: attempt {otherNumber} and attempt {thisNumber}. Untick the finish box to send only attempt {otherNumber}.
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
