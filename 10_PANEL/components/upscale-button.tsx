'use client'

import { useState } from 'react'
import { LoaderCircle, Maximize2 } from 'lucide-react'
import { approveUpscale, priceUpscale } from '@/app/[project]/review/upscale-actions'
import { useShownProvider } from '@/components/catalog-sync'
import { useProject } from '@/components/project-context'
import { useToast } from '@/components/toast'
import { Button } from '@/components/ui/button'
import { formatAmount } from '@/lib/money'
import { plainReason } from '@/lib/plain'
import { upscaleProblem, type UpscaleView } from '@/lib/upscale'

/**
 * Upscale the video on screen to 4K: press, see the price, press again. It is always this very
 * video made larger, never a new one; where that cannot be done the button is off and says why.
 */
export function UpscaleButton({ hfJobId, take, resolution, view, finishFirst, byteplusKey, decisionId }: {
  hfJobId: string
  take: string
  /** What the video was made at. */
  resolution: string | null
  /** A draft that Accept can still finish: then there is no upscale to offer, only the way to go. */
  finishFirst: boolean
  /** On Decided: the decision that accepted this video. Without it, the take is one waiting on Review. */
  decisionId?: string
  /** Whether this computer has the key API mode upscales with. */
  byteplusKey: boolean
  /** Where its upscale stands, from the worker. */
  view: UpscaleView | null
}) {
  const project = useProject()
  const shown = useShownProvider()
  const toaster = useToast()
  // The price asked for from this page. An older one that nobody confirmed is not brought back.
  const [asked, setAsked] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const mine = asked !== null && view?.priceId === asked ? view : null
  const state = view && ['sending', 'queued', 'generating', 'done', 'failed'].includes(view.state) && (asked === null || mine) ? view.state : asked ? mine?.state ?? 'pricing' : null
  const why = upscaleProblem({ resolution, provider: shown, byteplusKey })

  async function ask() {
    setBusy(true); setError(null)
    const r = await priceUpscale(project.slug, hfJobId, take, shown, decisionId).catch((e: Error) => ({ ok: false, error: e.message, priceId: undefined }))
    setBusy(false)
    if (r.ok && r.priceId) setAsked(r.priceId)
    else setError(r.error ?? 'Could not ask for the price.')
  }
  async function confirm(v: UpscaleView) {
    setBusy(true); setError(null)
    const r = await approveUpscale(project.slug, v.priceId, v.price!, shown).catch((e: Error) => ({ ok: false, error: e.message }))
    setBusy(false)
    if (!r.ok) { setError(r.error ?? 'Could not start the upscale.'); return }
    const waits = 'pending' in r && r.pending
    toaster.show({ tone: 'good', title: waits ? 'Sent to Hamed for approval' : 'Upscaling the video to 4K' })
    if (waits) setAsked(null)
  }

  const from = resolution && !/^4k$/i.test(resolution) ? `${resolution} video` : 'video'
  const row = 'flex min-h-9 flex-wrap items-center gap-3 text-[13px]'
  // One that is under way is still shown, so that nothing already paid for disappears.
  if (finishFirst && state === null) return <p className="text-[13px] text-muted">This is a draft, so it is finished, not upscaled. Press Accept to finish it in full quality.</p>

  const body = (() => {
    if (state === 'done') return <p className={`${row} text-upscale`}>Upscaled to 4K. The enlarged copy is its own take of this plan.</p>
    if (state === 'sending' || state === 'queued' || state === 'generating') {
      return (
        <p className={`${row} text-muted`} role="status">
          <LoaderCircle aria-hidden className="size-3.5 animate-spin" />
          {state === 'generating' ? 'Upscaling to 4K' : view?.reason ? `Upscale waiting: ${plainReason(view.reason)}` : 'Upscale queued'}
        </p>
      )
    }
    if (state === 'priced' && mine?.price) {
      return (
        <div className={row}>
          <Button type="button" tone="accent" pending={busy} pendingLabel="Sending" onClick={() => void confirm(mine)}>
            <Maximize2 aria-hidden className="size-3.5" /> Upscale to 4K for {formatAmount(mine.price)}
          </Button>
          <Button type="button" tone="ghost" disabled={busy} onClick={() => setAsked(null)}>Cancel</Button>
          {error && <span className="text-bad" dir="auto">{error}</span>}
        </div>
      )
    }
    const problem = error ?? (state === 'refused' ? plainReason(mine?.reason) : state === 'failed' ? `The upscale failed: ${plainReason(view?.reason) || 'no reason given'}` : null)
    return (
      <div className={row}>
        <Button type="button" tone="outline" disabled={why !== null} pending={busy || state === 'pricing'} pendingLabel="Getting the price" onClick={() => void ask()}>
          <Maximize2 aria-hidden className="size-3.5 text-upscale" /> Upscale this {from} to 4K
        </Button>
        {why ? <span className="text-muted">{why}</span>
          : problem ? <span className="text-bad" dir="auto">{problem}</span>
            : state === 'pricing' && mine?.reason ? <span className="text-muted" dir="auto">{plainReason(mine.reason)}</span> : null}
      </div>
    )
  })()

  return (
    <section aria-label="Upscale" className="space-y-2.5 rounded-lg border border-upscale/35 px-4 py-3.5">
      <p className="eyebrow flex items-center gap-2 text-upscale"><Maximize2 aria-hidden className="size-3.5" /> Upscale</p>
      <p className="text-[13px] text-muted">Enlarges this video file{shown === 'api' ? ' through BytePlus' : ''}. Seedance does not render it again.</p>
      {body}
    </section>
  )
}
