'use client'

import { useState } from 'react'
import { Check, LoaderCircle, Maximize2 } from 'lucide-react'
import { approveUpscale, priceUpscale } from '@/app/[project]/review/upscale-actions'
import { useShownProvider } from '@/components/catalog-sync'
import { useProject } from '@/components/project-context'
import { useToast } from '@/components/toast'
import { Button } from '@/components/ui/button'
import { Segmented } from '@/components/ui/segmented'
import { Select } from '@/components/ui/select'
import { formatAmount } from '@/lib/money'
import { plainReason } from '@/lib/plain'
import { toolLabel, TOPAZ_MODES, UPSCALE_TOOLS, upscaleProblem, type UpscaleTool, type UpscaleView } from '@/lib/upscale'

const UNDER_WAY = ['sending', 'queued', 'generating']

/**
 * Upscale the video on screen to 4K: pick the tool, see the price, press again. It is always this very
 * video made larger, never a new one. Each tool stands on its own, so a take can go through several at
 * once; every result comes back to Review as its own take of the plan, and is opened from here.
 */
export function UpscaleButton({ hfJobId, take, resolution, views, waiting, onOpen, finishFirst, byteplusKey, decisionId }: {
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
  /** Where its upscales stand, from the worker: one per tool. */
  views: UpscaleView[]
  /** The upscaled copies of this plan still waiting on Review. */
  waiting: { jobId: string; path: string }[]
  onOpen?: (path: string) => void
}) {
  const project = useProject()
  const shown = useShownProvider()
  const toaster = useToast()
  const [picked, setPicked] = useState<UpscaleTool | null>(null)
  // The prices asked for from this page, by tool. An older one that nobody confirmed is not brought back.
  const [asked, setAsked] = useState<Record<string, string | undefined>>({})
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const copyOf = (v: UpscaleView) => waiting.find((w) => w.jobId === v.jobId)
  // Under way, or its copy is waiting to be looked at: nothing to buy twice.
  const taken = (id: string) => views.some((v) => v.tool === id && (UNDER_WAY.includes(v.state) || (v.state === 'done' && copyOf(v))))
  // API mode upscales through BytePlus, which has ByteDance's alone.
  const tools = shown === 'api' ? UPSCALE_TOOLS.slice(0, 1) : UPSCALE_TOOLS
  const tool = tools.find((t) => t.id === picked) ?? tools.find((t) => !taken(t.id)) ?? tools[0]
  const topaz = 'mode' in tool
  const view = views.find((v) => v.tool === tool.id) ?? null
  const mine = view && view.priceId === asked[tool.id] ? view : null
  const pricing = Boolean(asked[tool.id]) && (!mine || mine.state === 'pricing')
  const why = upscaleProblem({ resolution, provider: shown, byteplusKey })

  async function ask() {
    setBusy(true); setError(null)
    const r = await priceUpscale(project.slug, hfJobId, take, shown, tool.id, decisionId).catch((e: Error) => ({ ok: false, error: e.message, priceId: undefined }))
    setBusy(false)
    if (r.ok && r.priceId) { const id = r.priceId; setPicked(tool.id); setAsked((a) => ({ ...a, [tool.id]: id })) }
    else setError(r.error ?? 'Could not ask for the price.')
  }
  async function confirm(v: UpscaleView) {
    setBusy(true); setError(null)
    const r = await approveUpscale(project.slug, v.priceId, v.price!, shown).catch((e: Error) => ({ ok: false, error: e.message }))
    setBusy(false)
    if (!r.ok) { setError(r.error ?? 'Could not start the upscale.'); return }
    const waits = 'pending' in r && r.pending
    toaster.show({ tone: 'good', title: waits ? 'Sent to Hamed for approval' : `Upscaling the video to 4K with ${toolLabel(v.tool)}` })
    if (waits) setAsked((a) => ({ ...a, [v.tool]: undefined }))
  }

  const standing = views.filter((v) => UNDER_WAY.includes(v.state) || v.state === 'done')
  // One that is under way is still shown, so that nothing already paid for disappears.
  if (finishFirst && standing.length === 0) return <p className="text-[13px] text-muted">This is a draft, so it is finished, not upscaled. Press Accept to finish it in full quality.</p>

  const from = resolution && !/^4k$/i.test(resolution) ? `${resolution} video` : 'video'
  const row = 'flex min-h-9 flex-wrap items-center gap-3 text-[13px]'
  const problem = error ?? (view?.state === 'failed' ? `The upscale failed: ${plainReason(view.reason) || 'no reason given'}` : mine?.state === 'refused' ? plainReason(mine.reason) : null)

  return (
    <section aria-label="Upscale" className="space-y-2.5 rounded-lg border border-upscale/35 px-4 py-3.5">
      <p className="eyebrow flex items-center gap-2 text-upscale"><Maximize2 aria-hidden className="size-3.5" /> Upscale</p>
      <p className="text-[13px] text-muted">Enlarges this video file{shown === 'api' ? ' through BytePlus' : ''}. Seedance does not render it again. The 4K copy comes {decisionId ? 'to' : 'back here on'} Review as another take of this plan.</p>

      {standing.length > 0 && (
        <ul className="divide-y divide-edge rounded-md border border-edge" role="status">
          {standing.map((v) => {
            const copy = copyOf(v)
            return (
              <li key={v.tool} className="flex min-h-10 flex-wrap items-center gap-2.5 px-3 py-1.5 text-[13px]">
                {v.state === 'done' ? <Check aria-hidden className="size-3.5 text-upscale" /> : <LoaderCircle aria-hidden className="size-3.5 animate-spin text-muted" />}
                <span className="font-medium text-fg">{toolLabel(v.tool)}</span>
                <span className="text-muted">
                  {v.state === 'done' ? (copy ? (onOpen ? '4K copy ready' : '4K copy ready on Review') : '4K copy made, no longer waiting on Review')
                    : v.state === 'generating' ? 'upscaling to 4K'
                      : v.reason ? `waiting: ${plainReason(v.reason)}` : 'queued'}
                </span>
                {copy && onOpen && <Button type="button" size="sm" tone="outline" className="ml-auto" onClick={() => onOpen(copy.path)}>Open it</Button>}
              </li>
            )
          })}
        </ul>
      )}

      {tools.length > 1 && (
        <div className="space-y-1.5">
          <div className="flex flex-wrap items-center gap-2">
            <Segmented
              aria-label="Upscale with"
              value={topaz ? 'topaz' : tool.id}
              options={[['bytedance', 'ByteDance'], ['bytedance-pro', 'ByteDance Pro'], ['topaz', 'Topaz']] as const}
              onChange={(t) => { setPicked(t === 'topaz' ? TOPAZ_MODES.find((m) => !taken(m.id))?.id ?? 'topaz' : t); setError(null) }}
            />
            {topaz && (
              <Select aria-label="Topaz mode" className="h-9 w-52" value={tool.id} onChange={(e) => { setPicked(e.target.value as UpscaleTool); setError(null) }}>
                {TOPAZ_MODES.map((m) => <option key={m.id} value={m.id}>{m.mode}{taken(m.id) ? ' (sent)' : ''}</option>)}
              </Select>
            )}
          </div>
          <p className="text-[13px] text-muted">{tool.hint}{topaz ? ' Higgsfield gives no exact price for Topaz beforehand, so the price shown is an estimate.' : ''}</p>
        </div>
      )}

      {taken(tool.id) ? (
        tools.length > 1 && <p className={`${row} text-muted`}>Already sent to {tool.label}. Choose another to compare.</p>
      ) : mine?.state === 'priced' && mine.price ? (
        <div className={row}>
          <Button type="button" tone="accent" pending={busy} pendingLabel="Sending" onClick={() => void confirm(mine)}>
            <Maximize2 aria-hidden className="size-3.5" /> Upscale to 4K with {tool.label} for {mine.estimated ? 'about ' : ''}{formatAmount(mine.price)}
          </Button>
          <Button type="button" tone="ghost" disabled={busy} onClick={() => setAsked((a) => ({ ...a, [tool.id]: undefined }))}>Cancel</Button>
          {error && <span className="text-bad" dir="auto">{error}</span>}
        </div>
      ) : (
        <div className={row}>
          <Button type="button" tone="outline" disabled={why !== null} pending={busy || pricing} pendingLabel="Getting the price" onClick={() => void ask()}>
            <Maximize2 aria-hidden className="size-3.5 text-upscale" /> Upscale this {from} to 4K
          </Button>
          {why ? <span className="text-muted">{why}</span>
            : problem && !pricing ? <span className="text-bad" dir="auto">{problem}</span>
              : pricing && mine?.reason ? <span className="text-muted" dir="auto">{plainReason(mine.reason)}</span> : null}
        </div>
      )}
    </section>
  )
}
