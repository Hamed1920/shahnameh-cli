'use client'

import { useState, useTransition } from 'react'
import { RotateCw, Trash2 } from 'lucide-react'
import { useShownProvider } from '@/components/catalog-sync'
import { Button } from '@/components/ui/button'
import { priceText } from '@/lib/finalize'
import type { Amount } from '@/lib/money'
import { actOnFailedJob } from './actions'

/**
 * Retry or Remove for one generation that failed. Retry runs it again as
 * queued, on this machine, priced by the worker before it spends; Remove only
 * takes it off this list. While a retry is on its way the buttons give way to
 * a line saying so.
 */
export function FailedActions({
  project, jobId, cost, sent, note,
}: {
  project: string
  jobId: string
  /** What one more run of this job cost last time, when known. */
  cost: Amount | null
  /** A retry was sent and the worker has not queued or refused it yet. */
  sent: boolean
  /** What is different about running it now (another provider, a model that needs the CLI). */
  note?: string | null
}) {
  const shown = useShownProvider()
  const [pending, start] = useTransition()
  const [error, setError] = useState<string | null>(null)
  const act = (action: 'retry' | 'dismiss') => start(async () => {
    setError(null)
    const r = await actOnFailedJob(project, jobId, action, shown)
    if (!r.ok) setError(r.error ?? 'Could not send it.')
  })

  if (sent) return <span className="text-xs whitespace-nowrap text-muted">Retry sent, waiting for the worker…</span>

  return (
    <div className="flex flex-col items-end gap-1.5">
      <div className="flex items-center gap-2">
        <Button type="button" size="sm" tone="outline" disabled={pending} onClick={() => act('retry')}
          title={cost ? `Generates it again on this machine, about ${priceText(cost)}` : 'Generates it again on this machine; the worker prices it first'}>
          <RotateCw aria-hidden className="size-3.5" /> Retry{cost && <span className="font-mono text-[11px] text-muted">≈ {cost.unit === 'credits' ? cost.value : priceText(cost)}</span>}
        </Button>
        <Button type="button" size="sm" tone="ghost" disabled={pending} onClick={() => act('dismiss')} title="Take it off this list. Nothing is generated.">
          <Trash2 aria-hidden className="size-3.5" /> Remove
        </Button>
      </div>
      {note && <span className="max-w-[16rem] text-[11px] leading-relaxed text-faint">{note}</span>}
      {error && <span role="alert" className="text-[11px] text-bad">{error}</span>}
    </div>
  )
}
