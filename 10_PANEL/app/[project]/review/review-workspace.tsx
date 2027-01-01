'use client'

import { toolLabel } from '@/lib/upscale'
import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Copy, Film } from 'lucide-react'
import { useHoldLiveRefresh } from '@/components/live-refresh'
import { PlayThroughButton, usePlayOrder } from '@/components/play-through'
import { UploadVideoButton } from '@/components/upload-video-button'
import type { RegenerateConfig } from '@/components/regenerate-button'
import { orderBy, reviewStops } from '@/lib/play-through'
import { useProject } from '@/components/project-context'
import { useToast } from '@/components/toast'
import { EmptyState } from '@/components/ui/card'
import { ContextMenu, type MenuEntry } from '@/components/ui/context-menu'
import { MenuNote } from '@/components/item-menu'
import { StickyHeader } from '@/components/ui/text'
import { cn } from '@/lib/cn'
import { episodeLabel, episodesIn, shortEpisode, NO_EPISODE_LABEL } from '@/lib/episodes'
import { sizeText } from '@/lib/finalize'
import type { Amount } from '@/lib/money'
import type { CatalogEntity, ReviewItem } from '@/lib/types'
import type { UploadPlans } from '@/lib/video-upload'
import { Kbd, ReviewStage, isTyping, type QueuedDecision } from './review-stage'

/** How long a decision can be taken back before it is actually recorded. */
const UNDO_MS = 6000

interface Held extends QueuedDecision {
  id: number
  timer: ReturnType<typeof setTimeout>
}

let seq = 0

/** The toast for a decision still inside its Undo window. */
const heldToast = (heldId: number) => `review-held-${heldId}`

/**
 * The review page: one candidate at a time, a strip to move between them, and
 * a short Undo window on every decision.
 *
 * Undo is real rather than cosmetic: the decision is only sent once the window
 * closes, so nothing reaches the worker -- and no credits are spent -- until
 * then. Every stage stays mounted (hidden) so moving away and back, or undoing,
 * keeps what was typed and uploaded.
 */
export function ReviewWorkspace({ items, catalog, episodeTitles, regenCfg, byteplusKey, prices, uploadPlans }: {
  items: ReviewItem[]
  catalog: CatalogEntity[]
  /** Where an uploaded video can go; null when this project does not take one. */
  uploadPlans: UploadPlans[] | null
  /** For the "Continue from here" panel on an earlier attempt. */
  regenCfg: RegenerateConfig
  byteplusKey: boolean
  prices: Record<string, Amount>
  /** EP001 -> "Zahhak Entry", from the episode folders on disk. */
  episodeTitles: Record<string, string>
}) {
  const project = useProject()
  const [currentPath, setCurrentPath] = useState<string | null>(items[0]?.candidate.path ?? null)
  /** '' is every episode; 'none' is everything that is not footage. */
  const [episodeFilter, setEpisodeFilter] = useState('')
  const [held, setHeld] = useState<Held[]>([])
  const [saving, setSaving] = useState<Set<string>>(new Set())
  const toaster = useToast()
  const [menu, setMenu] = useState<{ at: { x: number; y: number }; entries: MenuEntry[] } | null>(null)
  const [copied, setCopied] = useState<string | null>(null)
  // The viewer's own arrangement (Reorder), shared with the Play through button; empty means as numbered.
  const [playOrder] = usePlayOrder('review')
  const sorted = useMemo(() => orderBy(items, playOrder, (i) => i.candidate.sidecar.target), [items, playOrder])
  const heldRef = useRef(held)
  heldRef.current = held

  const hidden = new Set([...held.map((h) => h.path), ...saving])
  /**
   * Reviewing one episode at a time. The filter is only which candidates are on
   * the strip -- a decision on any of them is the same decision either way, and
   * turning the filter off brings the rest straight back.
   */
  const inEpisode = useCallback(
    (i: ReviewItem) =>
      !episodeFilter
        ? true
        : episodeFilter === 'none'
          ? i.context.episode === null
          : i.context.episode === episodeFilter,
    [episodeFilter],
  )
  const waiting = sorted.filter((i) => !hidden.has(i.candidate.path))
  const queue = waiting.filter(inEpisode)
  const episodes = episodesIn([], waiting.map((i) => i.context.episode))
  const looseItems = waiting.some((i) => i.context.episode === null)
  const countIn = (episode: string) =>
    waiting.filter((i) => (episode === 'none' ? i.context.episode === null : i.context.episode === episode)).length
  const current = queue.find((i) => i.candidate.path === currentPath) ?? queue[0] ?? null
  // One place per plan. A plan with more than one take waiting (an attempt continued from an earlier one, say)
  // is still one row; each take is a button under it, and a switcher on the page, so none is out of reach.
  const plans = (() => {
    const groups = new Map<string, ReviewItem[]>()
    for (const i of queue) {
      const key = i.candidate.sidecar.target
      const group = groups.get(key)
      if (group) group.push(i)
      else groups.set(key, [i])
    }
    return [...groups.values()].map((g) => g.sort((a, b) => a.context.attemptNumber - b.context.attemptNumber))
  })()
  const planOf = (item: ReviewItem | null) => (item ? plans.find((g) => g.includes(item)) ?? null : null)
  /** The take a plan opens on: the one on screen if it is this plan's, else the newest waiting. */
  const repOf = (group: ReviewItem[]) => (current && group.includes(current) ? current : group[group.length - 1])
  const index = current ? queue.indexOf(current) : -1
  const planIndex = current ? plans.findIndex((g) => g.includes(current)) : -1
  const shownRef = useRef<string | null>(null)
  shownRef.current = current?.candidate.path ?? null

  // Play through: the strip as it stands (the episode filter applies), a stop per shot.
  const playStops = useMemo(
    () =>
      reviewStops(
        queue.map((i) => {
          const s = i.candidate.sidecar
          return {
            path: i.candidate.path,
            target: s.target,
            title: i.context.label ?? i.context.scene ?? s.target.slice(-12),
            subtitle: i.context.beats.join(' → ') || undefined,
            take: i.candidate.take,
            stage: s.stage,
            attempt: s.attempt,
            createdAt: s.createdAt,
          }
        }),
      ),
    // `queue` is rebuilt every render; its paths are what matter.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [queue.map((i) => i.candidate.path).join('|')],
  )

  /** The next candidate after `path` in page order that is still in the queue. */
  const nextAfter = useCallback(
    (path: string, skip: Set<string>) => {
      const order = sorted.filter(inEpisode).map((i) => i.candidate.path)
      const at = order.indexOf(path)
      const rest = [...order.slice(at + 1), ...order.slice(0, Math.max(at, 0))]
      return rest.find((p) => !skip.has(p)) ?? null
    },
    [sorted, inEpisode],
  )

  const commit = useCallback(
    async (h: Held) => {
      setHeld((all) => all.filter((x) => x.id !== h.id))
      toaster.dismiss(heldToast(h.id))
      setSaving((s) => new Set(s).add(h.path))
      const r = await h.commit().catch((e: Error) => ({ ok: false, error: e.message }))
      if (r.ok) {
        toaster.show({ tone: 'good', title: `${h.title} ${h.verdict}`, detail: 'Sent to the worker.', duration: 2500 })
        // The server refresh removes it from `items`; until then it stays hidden.
      } else {
        setSaving((s) => { const n = new Set(s); n.delete(h.path); return n })
        toaster.show({
          tone: 'bad',
          title: `${h.title} was not saved`,
          detail: r.error ?? 'Something went wrong sending it. Try again.',
          action: { label: 'Open', onClick: () => setCurrentPath(h.path) },
        })
      }
    },
    [toaster],
  )

  const onQueue = useCallback(
    (d: QueuedDecision) => {
      const id = ++seq
      const h: Held = { ...d, id, timer: setTimeout(() => commit(h), UNDO_MS) }
      setHeld((all) => [...all, h])
      const verb = d.verdict === 'accepted' ? 'Accepted' : d.verdict === 'discarded' ? 'Discarded' : d.regenerates ? 'Denied, regenerating' : 'Denied'
      toaster.show({
        id: heldToast(id),
        title: `${verb} ${d.title}`,
        detail: 'Sent when the bar runs out.',
        action: { label: 'Undo', onClick: () => undo(id) },
        duration: null,
        countdown: UNDO_MS,
      })
      setCurrentPath(nextAfter(d.path, new Set([...hidden, d.path])))
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [commit, toaster, nextAfter, held, saving],
  )

  function undo(heldId: number) {
    const h = heldRef.current.find((x) => x.id === heldId)
    if (!h) return
    clearTimeout(h.timer)
    setHeld((all) => all.filter((x) => x.id !== heldId))
    toaster.dismiss(heldToast(heldId))
    setCurrentPath(h.path)
  }

  // Once the server stops listing a saved candidate, forget it.
  useEffect(() => {
    const listed = new Set(items.map((i) => i.candidate.path))
    setSaving((s) => {
      const n = new Set([...s].filter((p) => listed.has(p)))
      return n.size === s.size ? s : n
    })
  }, [items])

  // Leaving the page records anything still waiting out its Undo window.
  //  - Another page of the panel: this unmounts, and each is committed as usual.
  //  - Closing the tab, reloading, typing another address: nothing unmounts, so
  //    each is sent with a beacon as the page goes (api/decide). A decision with
  //    uploaded files may be too big for a beacon (about 64 KB), so for those the
  //    browser still asks before leaving.
  useEffect(() => {
    const warn = (e: BeforeUnloadEvent) => {
      if (heldRef.current.some((h) => h.hasUploads)) { e.preventDefault(); e.returnValue = '' }
    }
    const flush = () => {
      for (const h of heldRef.current) {
        if (navigator.sendBeacon(`/${project.slug}/api/decide`, h.form)) clearTimeout(h.timer)
      }
    }
    window.addEventListener('beforeunload', warn)
    window.addEventListener('pagehide', flush)
    return () => {
      window.removeEventListener('beforeunload', warn)
      window.removeEventListener('pagehide', flush)
      heldRef.current.forEach((h) => { clearTimeout(h.timer); void h.commit() })
    }
  }, [project.slug])

  // New videos arrive through <LiveRefresh> in the layout. It waits while a
  // decision is still in its Undo window.
  useHoldLiveRefresh(held.length > 0)

  // A new video lands in the strip; say so unless it is already on screen.
  const seenRef = useRef<Set<string> | null>(null)
  useEffect(() => {
    if (!seenRef.current) {
      seenRef.current = new Set(items.map((i) => i.candidate.path))
      return
    }
    const seen = seenRef.current
    const fresh = items.filter((i) => !seen.has(i.candidate.path))
    fresh.forEach((i) => seen.add(i.candidate.path))
    const unseen = fresh.filter((i) => !i.candidate.failedDecision && i.candidate.path !== shownRef.current)
    if (unseen.length === 0) return
    const first = unseen[0]
    const s = first.candidate.sidecar
    const name = first.context.label ?? first.context.scene ?? s.target
    const text =
      unseen.length > 1
        ? `${unseen.length} new videos to review`
        : `New: ${name}${first.context.attemptNumber > 1 ? ` · attempt ${first.context.attemptNumber}` : ''}${s.upscale ? ` · upscaled with ${toolLabel(s.upscale.tool)}` : s.uploaded ? ' · uploaded video' : s.stage === 'final' ? ' · final' : ''}`
    toaster.show({ tone: 'new', title: text, action: { label: 'Open', onClick: () => setCurrentPath(first.candidate.path) }, duration: 10000 })
  }, [items, toaster])

  // A video uploaded from here opens by itself once the worker has put it on Review.
  const [awaiting, setAwaiting] = useState<string | null>(null)
  useEffect(() => {
    const arrived = awaiting && items.find((i) => i.candidate.hfJobId === `upload-${awaiting}`)
    if (!arrived) return
    setEpisodeFilter('')
    setCurrentPath(arrived.candidate.path)
    setAwaiting(null)
  }, [items, awaiting])

  // J / K move through the queue.
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (e.defaultPrevented || isTyping(e.target) || e.ctrlKey || e.metaKey || e.altKey) return
      if (document.querySelector('[role=dialog]') || !current) return
      const step = e.key === 'j' || e.key === 'J' ? 1 : e.key === 'k' || e.key === 'K' ? -1 : 0
      if (!step || plans.length < 2) return
      e.preventDefault()
      const next = plans[(planIndex + step + plans.length) % plans.length]
      setCurrentPath(next[next.length - 1].candidate.path)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [current, plans, planIndex])

  /** The episode chips as a menu, plus what this one candidate is. */
  const menuFor = (i: ReviewItem): MenuEntry[] => [
    { heading: `${i.context.label ?? i.context.scene ?? i.candidate.sidecar.target} · ${i.candidate.sidecar.target}` },
    {
      caption: 'Review only',
      chips: [
        { label: 'All', active: !episodeFilter, onSelect: () => setEpisodeFilter('') },
        ...episodes.map((e) => ({ label: shortEpisode(e), active: episodeFilter === e, onSelect: () => setEpisodeFilter(e) })),
        ...(looseItems ? [{ label: 'No episode', active: episodeFilter === 'none', onSelect: () => setEpisodeFilter('none') }] : []),
      ],
    },
    { divider: true },
    { label: 'Open it', icon: <Film className="size-3.5" />, onSelect: () => setCurrentPath(i.candidate.path) },
    {
      label: 'Copy the shot id',
      icon: <Copy className="size-3.5" />,
      onSelect: () => {
        const id = i.candidate.sidecar.target
        navigator.clipboard.writeText(id).then(() => {
          setCopied(`Copied ${id}`)
          setTimeout(() => setCopied(null), 2200)
        }, () => setCopied('Could not copy that.'))
      },
    },
  ]

  return (
    <div>
      {/* ------------------------------------------------ queue strip */}
      <StickyHeader>
        <div className="flex items-end gap-5">
          <h1 className="font-display text-[40px] leading-[0.9] text-fg">Review</h1>
          <span className="pb-0.5 font-mono text-xs text-muted tabular-nums">
            {queue.length === 0 ? 'nothing waiting' : (
              <>
                <span className="text-fg">{String(planIndex + 1).padStart(2, '0')}</span>
                <span className="text-faint"> / {String(plans.length).padStart(2, '0')}</span>
              </>
            )}
          </span>
          <div className="ml-auto flex items-center gap-4 pb-0.5">
            {plans.length > 1 && (
              <span className="hidden items-center gap-1.5 text-xs text-faint sm:flex">
                <Kbd>J</Kbd> <Kbd>K</Kbd> <span className="ml-1">to move</span>
              </span>
            )}
            {uploadPlans && <UploadVideoButton plans={uploadPlans} current={current?.candidate.sidecar.target ?? null} onSent={setAwaiting} />}
            <PlayThroughButton stops={playStops} scope="review" />
          </div>
        </div>
        {(episodes.length > 1 || (episodes.length === 1 && looseItems)) && (
          <div className="mt-5 flex flex-wrap items-center gap-1.5">
            <span className="mr-1 text-[11.5px] text-faint">Episode</span>
            {[{ id: '', label: 'All' }, ...episodes.map((e) => ({ id: e, label: episodeLabel(e, episodeTitles) })),
              ...(looseItems ? [{ id: 'none', label: NO_EPISODE_LABEL }] : [])].map((e) => {
              const on = episodeFilter === e.id
              return (
                <button
                  key={e.id || 'all'}
                  type="button"
                  aria-pressed={on}
                  onClick={() => setEpisodeFilter(e.id)}
                  className={cn(
                    'focus-ring h-6 cursor-pointer rounded-full border px-2.5 text-[11.5px] transition',
                    on ? 'border-accent bg-accent/8 text-fg' : 'border-edge text-muted hover:border-edge-strong',
                  )}
                >
                  {e.label}
                  <span className="ml-1.5 font-mono text-faint tabular-nums">{e.id ? countIn(e.id) : waiting.length}</span>
                </button>
              )
            })}
          </div>
        )}
      </StickyHeader>

      <div className={cn('grid gap-6 lg:gap-8', queue.length > 0 && 'lg:grid-cols-[264px_minmax(0,1fr)] xl:grid-cols-[300px_minmax(0,1fr)]')}>
        {/* ------------------------------------------------ plans, down the side */}
        {queue.length > 0 && (
          <nav
            aria-label="Plans waiting for review"
            className={cn(
              // Beside the stage on a wide screen, stuck under the header and scrolling on its own; a row above it on a narrow one.
              'scroll-pane-x -mx-1 flex gap-1.5 overflow-x-auto px-1 pb-1',
              'lg:sticky lg:top-[calc(var(--sticky-h,0px)+1.5rem)] lg:mx-0 lg:max-h-[calc(100vh-var(--sticky-h,0px)-3rem)]',
              'lg:flex-col lg:gap-1 lg:self-start lg:overflow-x-visible lg:overflow-y-auto lg:px-0 lg:pb-0 lg:pr-1',
            )}
          >
            {plans.map((group) => {
              const i = repOf(group)
              const on = group.includes(current as ReviewItem)
              const c = i.context
              const latest = c.latest
              // The newest output of the plan, by size: 480p, 1080p, 4K. The stage only where no size was recorded.
              const size = latest?.resolution ? sizeText(latest.resolution) : latest?.stage ?? null
              return (
                <Fragment key={i.candidate.sidecar.target}>
                <button
                  type="button"
                  onClick={() => setCurrentPath(i.candidate.path)}
                  onContextMenu={(ev) => { ev.preventDefault(); ev.stopPropagation(); setMenu({ at: { x: ev.clientX, y: ev.clientY }, entries: menuFor(i) }) }}
                  aria-current={on ? 'true' : undefined}
                  title={[
                    c.label,
                    latest && size && `Latest output: attempt ${latest.number}, ${size}${latest.upscaled ? ' upscaled copy' : latest.stage && latest.stage !== size ? ` ${latest.stage}` : ''}`,
                    c.beats.join(' → '),
                  ].filter(Boolean).join('\n')}
                  ref={on ? (el) => el?.scrollIntoView({ block: 'nearest', inline: 'nearest' }) : undefined}
                  className={cn(
                    'focus-ring flex min-h-8 shrink-0 cursor-pointer items-center gap-2 rounded-md border px-3 py-1 text-left transition-colors duration-150 lg:w-full',
                    on ? 'border-fg bg-fg text-ink' : 'border-edge text-muted hover:border-edge-strong hover:text-fg',
                  )}
                >
                  <span
                    aria-hidden
                    className={cn(
                      'size-1.5 shrink-0 rounded-full',
                      i.candidate.failedDecision
                        ? 'bg-bad'
                        : i.candidate.sidecar.stage === 'final'
                          ? 'bg-good'
                          : on ? 'bg-ink/35' : 'bg-faint',
                    )}
                  />
                  <span className="min-w-0 font-mono text-xs font-medium whitespace-nowrap lg:flex-1 lg:whitespace-normal lg:[overflow-wrap:anywhere]">
                    {c.label ?? c.scene ?? i.candidate.sidecar.target.slice(-12)}
                  </span>
                  {size && (
                    <span className={cn('shrink-0 font-mono text-[11px]', on ? 'text-ink/60' : latest?.upscaled ? 'text-upscale' : latest?.stage === 'final' ? 'text-good' : 'text-muted')}>{size}{latest?.upscaled ? ' upscaled' : ''}</span>
                  )}
                  {i.context.attemptNumber > 1 && (
                    <span className={cn('shrink-0 font-mono text-[11px]', on ? 'text-ink/50' : 'text-faint')}>×{i.context.attemptNumber}</span>
                  )}
                  {group.length > 1 && (
                    <span className={cn('shrink-0 rounded-full px-1.5 font-mono text-[10px] leading-[16px]', on ? 'bg-ink/15 text-ink' : 'bg-accent/15 text-accent')} title={`${group.length} takes of this plan are waiting`}>{group.length}</span>
                  )}
                </button>
                {on && group.length > 1 && (
                  <div className="flex shrink-0 flex-wrap items-center gap-1 lg:pb-1 lg:pl-3" role="group" aria-label="Takes of this plan waiting for review">
                    {group.map((x) => (
                      <button
                        key={x.candidate.path}
                        type="button"
                        onClick={() => setCurrentPath(x.candidate.path)}
                        aria-current={x === current ? 'true' : undefined}
                        title={`Attempt ${x.context.attemptNumber}${x.candidate.sidecar.upscale ? ` · 4K upscaled copy · ${toolLabel(x.candidate.sidecar.upscale.tool)}` : x.candidate.sidecar.stage ? ` · ${x.candidate.sidecar.stage}` : ''}`}
                        className={cn(
                          'focus-ring h-6 cursor-pointer rounded border px-1.5 font-mono text-[11px] transition-colors duration-150',
                          x.candidate.sidecar.upscale ? (x === current ? 'border-upscale text-upscale' : 'border-upscale/40 text-upscale/80 hover:border-upscale') : x === current ? 'border-fg text-fg' : 'border-edge text-muted hover:border-edge-strong hover:text-fg',
                        )}
                      >
                        #{x.context.attemptNumber}{x.candidate.sidecar.upscale ? ` ${toolLabel(x.candidate.sidecar.upscale.tool)}` : ''}
                      </button>
                    ))}
                  </div>
                )}
                </Fragment>
              )
            })}
          </nav>
        )}

        <div className={cn('min-w-0', queue.length > 0 && 'lg:col-start-2 lg:row-start-1')}>
      {/* ------------------------------------------------ stages */}
      {queue.length === 0 && held.length === 0 && (
        <EmptyState className="py-28">
          {waiting.length > 0 ? (
            <>
              <p className="font-display text-4xl text-fg">Nothing waiting in this episode.</p>
              <p className="mx-auto mt-4 max-w-md">
                {waiting.length} video{waiting.length === 1 ? '' : 's'} elsewhere.{' '}
                <button type="button" onClick={() => setEpisodeFilter('')} className="focus-ring cursor-pointer underline">
                  Show every episode
                </button>
              </p>
            </>
          ) : (
            <>
              <p className="font-display text-4xl text-fg">All caught up.</p>
              <p className="mx-auto mt-4 max-w-md">
                New videos from the worker appear here on their own. Everything you decided is on the
                Decided page.
              </p>
            </>
          )}
        </EmptyState>
      )}

      {items.map((i) => (
        <ReviewStage
          key={i.candidate.path}
          item={i}
          catalog={catalog}
          regenCfg={regenCfg}
          byteplusKey={byteplusKey}
          prices={prices}
          active={i === current}
          near={planIndex >= 0 && Boolean(planOf(i)) && Math.abs(plans.indexOf(planOf(i)!) - planIndex) <= 1}
          onQueue={onQueue}
          siblings={(planOf(i) ?? []).map((x) => ({ path: x.candidate.path, number: x.context.attemptNumber, stage: x.candidate.sidecar.stage, from: x.context.attemptFrom, finals: x.context.ownFinals, jobId: x.candidate.sidecar.jobId, upscaled: x.candidate.sidecar.upscale ? toolLabel(x.candidate.sidecar.upscale.tool) : null, here: x === i }))}
          onOpen={setCurrentPath}
        />
      ))}
        </div>
      </div>

      <ContextMenu at={menu?.at ?? null} entries={menu?.entries ?? []} onClose={() => setMenu(null)} />
      {copied && <MenuNote text={copied} bad={copied.startsWith('Could not')} />}
    </div>
  )
}
