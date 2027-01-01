'use client'

import { useCallback, useEffect, useId, useRef, useState } from 'react'
import { AnimatePresence, motion } from 'motion/react'
import { Coins, Pause, Play, RotateCcw, Sparkles, Trash2, X } from 'lucide-react'
import { decide, type ActionResult } from '../actions'
import { AttemptHistory } from '@/components/attempt-history'
import { useShownProvider } from '@/components/catalog-sync'
import { DraftDeadline, FinalBadges, FinalIcon, FinalPickBanner, FinalResolutionChoice, FinalTarget, type FinalPick } from '@/components/finalize-button'
import { UpscaleButton } from '@/components/upscale-button'
import { finishInstead, toolLabel } from '@/lib/upscale'
import type { RegenerateConfig } from '@/components/regenerate-button'
import { MentionTextarea } from '@/components/mention-textarea'
import { ReferenceEditor, useMentionOptions, sameRefFor, useReferenceEdits } from '@/components/reference-editor'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import { Checkbox } from '@/components/ui/checkbox'
import { Disclosure } from '@/components/ui/disclosure'
import { Field, Input } from '@/components/ui/field'
import { Segmented } from '@/components/ui/segmented'
import { EASE, SPRING_SNAPPY } from '@/components/ui/motion-tokens'
import { Badge } from '@/components/ui/text'
import { isVideo } from '@/lib/asset'
import { priceKey } from '@/lib/batch-rules'
import { finalResolutionsFor, hasSound } from '@/lib/models'
import { looksLikeWholePrompt } from '@/lib/note-shape'
import { useAssetUrls, useProject } from '@/components/project-context'
import { cn } from '@/lib/cn'
import { draftInfo, estimateText, finalLabel, finalsSummary, makeFinalLabel, newGenerationNote, recordProvider, sizeText } from '@/lib/finalize'
import type { Amount } from '@/lib/money'
import type { AttemptEntry, CatalogEntity, FinalOf, ReviewItem, Verdict } from '@/lib/types'

export interface QueuedDecision {
  path: string
  title: string
  verdict: Verdict
  regenerates: boolean
  /** Actually records the decision. Resolves with the server's answer. */
  commit: () => Promise<ActionResult>
  /**
   * The same decision as a form, for sending with navigator.sendBeacon when the
   * page is closed or reloaded inside the Undo window (review-workspace.tsx).
   */
  form: FormData
  /** Carries uploaded files: may be too big for a beacon, so leaving still warns. */
  hasUploads: boolean
}

/** True while the reviewer is typing, so single-key shortcuts stay out of the way. */
export function isTyping(target: EventTarget | null) {
  const el = target as HTMLElement | null
  return Boolean(el && (el.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName)))
}

export function Kbd({ className, children }: { className?: string; children: React.ReactNode }) {
  return (
    <kbd
      className={cn(
        'inline-grid h-[18px] min-w-[18px] place-items-center rounded-[4px] border border-edge-strong px-1 font-mono text-[10px] leading-none text-muted',
        className,
      )}
    >
      {children}
    </kbd>
  )
}

function Player({ path, label, videoRef }: { path: string; label?: string; videoRef?: React.Ref<HTMLVideoElement> }) {
  const { assetUrl } = useAssetUrls()
  const cls = 'max-h-[66vh] w-full rounded-xl border border-edge object-contain'
  return (
    <figure className="min-w-0">
      {label && <figcaption className="eyebrow mb-3 text-muted">{label}</figcaption>}
      {isVideo(path) ? (
        <video ref={videoRef} src={assetUrl(path)} className={cn(cls, 'bg-black')} controls loop playsInline preload="metadata" />
      ) : (
        // eslint-disable-next-line @next/next/no-img-element
        <img src={assetUrl(path)} alt={label ?? ''} className={cn(cls, 'checker')} />
      )}
    </figure>
  )
}

/**
 * One candidate under review: the video large, its references as one numbered
 * row, the history of earlier attempts, and the decision panel pinned beside
 * it so the submit button never scrolls away.
 */
export function ReviewStage({
  item,
  catalog,
  regenCfg,
  byteplusKey,
  prices,
  active,
  near = false,
  onQueue,
  siblings = [],
  onOpen,
}: {
  item: ReviewItem
  catalog: CatalogEntity[]
  regenCfg: RegenerateConfig
  /** Whether this computer can upscale in API mode. */
  byteplusKey: boolean
  prices: Record<string, Amount>
  active: boolean
  /** Next to the active one on the strip: load its video now, so moving to it is instant. */
  near?: boolean
  onQueue: (d: QueuedDecision) => void
  /** Every take of this same plan waiting for review, this one included (`here`), oldest first. */
  siblings?: { path: string; number: number; stage: 'draft' | 'final' | null; from: number | null; finals?: FinalOf[]; jobId: string; upscaled?: string | null; here?: boolean }[]
  onOpen?: (path: string) => void
}) {
  // Every stage stays mounted so what was typed survives moving around, but a
  // video loads only once its stage is on screen or next to it, not all at once.
  const [seen, setSeen] = useState(active || near)
  if ((active || near) && !seen) setSeen(true)
  const project = useProject()
  // What the next click generates through; prices in ctx.cost are for it too.
  const shown = useShownProvider()
  const { assetUrl } = useAssetUrls()
  const { candidate, context: ctx } = item
  const s = candidate.sidecar
  const root = useRef<HTMLDivElement>(null)
  const form = useRef<HTMLFormElement>(null)
  const pillId = useId()

  const [verdict, setVerdict] = useState<Verdict | null>(null)
  const [notes, setNotes] = useState('')
  const [tags, setTags] = useState('')
  // An upscaled copy is the same video made larger, so there is nothing to run again: Accept or Deny, no more.
  const upscaled = s.upscale ?? null
  // Nor is there for a video somebody uploaded: it was not made from a prompt here.
  const uploaded = s.uploaded ?? null
  const asIs = Boolean(upscaled || uploaded)
  const [requeue, setRequeue] = useState(!asIs)
  // Deny + regenerate: a note on the old prompt, or the prompt replaced whole.
  const [promptMode, setPromptMode] = useState<'note' | 'replace'>('note')
  // On a 1080p final, sending it back is two different things: Modify runs the final again with the changes;
  // Deny falls back to a cheap draft, as for any rejected take.
  const isFinal = s.stage === 'final' && !asIs
  const [redo, setRedo] = useState<'final' | 'draft'>('draft')
  // An accepted draft made as a Higgsfield draft is, by default, finished as itself at 1080p -- no new generation --
  // provided nothing about it changes. Switching this off asks for a new 1080p from scratch instead.
  const [finish, setFinish] = useState(true)
  // The prompt with its revision notes written in, so replacing starts from what this take was told.
  const startPrompt = ctx.effectivePrompt || (s.basePrompt ?? s.prompt ?? '')
  const [draftPrompt, setDraftPrompt] = useState(startPrompt)
  // null: no choice to make (not a denial that regenerates); otherwise whether the prompt is replaced.
  const replacing = verdict === 'denied' && requeue ? promptMode === 'replace' : null
  // A whole prompt pasted into the note box: the worker uses it as the new prompt (see lib/note-shape.ts).
  const noteIsPrompt = replacing === false && looksLikeWholePrompt(notes)
  // A note this long is more likely a prompt than a fix, whatever it opens with: offer to treat it as one.
  const noteIsLong = replacing === false && !noteIsPrompt && notes.trim().length >= 600
  // Sound is on by default for whatever this decision queues, whatever this take had.
  const [sound, setSound] = useState(true)
  const [error, setError] = useState<string | null>(candidate.failedDecision?.reason ?? null)
  // A video model with a sound setting: the only kind where "silent" and the Sound choice mean anything.
  const isVideoJob = hasSound(s.model)
  const wasSilent = String(s.params?.generate_audio) === 'false'
  const [checking, setChecking] = useState(false)
  const [comparing, setComparing] = useState<AttemptEntry | null>(null)
  // Send any attempt of this plan to 1080p, independent of the verdict on the take on screen: select it (the banner
  // says which and what it costs), then confirm. `sent` shows a request at once, before the worker has queued it.
  const [pick, setPick] = useState<FinalPick | null>(null)
  // `base` is how many 1080p versions the attempt had when it was sent, so the request reads as version base+1 until the server lists it.
  const [sent, setSent] = useState<{ jobId: string; number: number; base: number; resolution: string }[]>([])
  const finalsFor = (jobId: string, server: FinalOf[]): FinalOf[] => [
    ...server,
    ...sent.filter((x) => x.jobId === jobId && x.base >= server.length).map((x): FinalOf => ({ jobId: null, version: x.base + 1, state: 'requested', resolution: x.resolution })),
  ]
  const markSent = (jobId: string, number: number, base: number, resolution: string) => setSent((x) => [...x, { jobId, number, base, resolution }])
  // What a final sent from here renders at. One choice for the page; an attempt whose model lacks it gets its usual one.
  const [finalRes, setFinalRes] = useState('')
  const finalAt = (choices: string[]) => (choices.includes(finalRes) ? finalRes : choices[0] ?? regenCfg.videoFinalResolution)
  const ownChoices = finalResolutionsFor(s.model, regenCfg)
  const ownRes = finalAt(ownChoices)
  const costAt = (model: string, params: Record<string, unknown> | undefined, resolution: string) => prices[priceKey(model, { ...params, resolution })] ?? null
  const ownCost = ownRes === regenCfg.videoFinalResolution ? ctx.cost.final : costAt(s.model, s.params, ownRes)
  const pickEntry = (e: AttemptEntry) => setPick({ number: e.number, jobId: e.jobId, decisionId: e.decisionId, cost: e.finalizeCost, model: e.source?.model, params: e.source?.params, draft: e.provider, info: e.draftInfo, made: finalsFor(e.jobId, e.finals).length })
  const pickChoices = pick?.model ? finalResolutionsFor(pick.model, regenCfg) : []
  const pickRes = finalAt(pickChoices)
  const pickNow = pick && { ...pick, cost: pickRes === regenCfg.videoFinalResolution || !pick.model ? pick.cost : costAt(pick.model, pick.params, pickRes) }
  const ownFinals = finalsFor(s.jobId, ctx.ownFinals)
  const pickOwn = () => setPick({ number: ctx.attemptNumber, jobId: s.jobId, decisionId: '', cost: ctx.cost.final, model: s.model, params: s.params, draft: recordProvider(s), info: draftInfo(s), made: ownFinals.length })
  // Another attempt of this plan is the one going to 1080p: selected here, sent from here, or sent before.
  const pickOther = pickNow && pickNow.jobId !== s.jobId ? pickNow : null
  const sentOther = sent.filter((x) => x.jobId !== s.jobId).at(-1)
  const otherFinal = sentOther
    ? { number: sentOther.number, jobId: null, state: 'requested' as const, version: sentOther.base + 1, resolution: sentOther.resolution }
    : (ctx.finals.filter((f) => f.number !== ctx.attemptNumber).at(-1) ?? null)
  const hasOther = Boolean(pickOther || otherFinal)
  // The finish tick starts ON, and OFF while another attempt is the one going to 1080p, until the reviewer touches it.
  const [finishTouched, setFinishTouched] = useState(false)
  const edits = useReferenceEdits(item.editable)

  const title = ctx.label ?? ctx.scene ?? s.target
  const regenerates = verdict === 'denied' ? requeue : verdict === 'discarded' ? false : s.stage === 'draft'
  // Before a verdict, assume the list may still matter.
  const refsEditable = verdict === null ? true : regenerates
  const lockedReason =
    verdict === 'discarded'
      ? 'Discarding files nothing, so references and uploads here are ignored.'
      : verdict === 'denied'
        ? 'Nothing is regenerated, so the references stay as they are. An uploaded image is still filed for later.'
        : 'This is a final render, so nothing else is generated. An uploaded image is filed for later.'

  // What "@" offers: exactly the references in use, in the order the model gets them.
  const mentionOptions = useMentionOptions(edits, catalog)
  const sameRef = sameRefFor(catalog)

  const choose = useCallback((v: Verdict) => {
    setVerdict(v)
    requestAnimationFrame(() => root.current?.querySelector<HTMLTextAreaElement>('textarea[name=notes]')?.focus())
  }, [])

  const modify = useCallback(() => { setRedo('final'); choose('denied') }, [choose])
  const deny = useCallback(() => { setRedo('draft'); choose('denied') }, [choose])

  const submit = useCallback(async () => {
    if (!verdict || checking || !form.current) return
    if (replacing && !draftPrompt.trim()) {
      setError('Write the new prompt, or switch back to a note.')
      return
    }
    if (verdict === 'denied' && !notes.trim() && !replacing) {
      setError('A denial needs a note saying what is wrong — that note is what drives the fix.')
      return
    }
    setError(null)
    setChecking(true)
    const fd = new FormData(form.current)
    edits.serialize(fd, regenerates)
    // Refused if the switch moved since this page showed its price (lib/job-requests.ts).
    fd.set('shownProvider', shown)
    const check = new FormData()
    for (const [k, v] of fd.entries()) check.append(k, v)
    check.set('validateOnly', '1')
    check.set('project', project.slug)
    const r = await decide(null, check)
    setChecking(false)
    if (!r.ok) {
      setError(r.error ?? 'Could not check this decision.')
      return
    }
    fd.set('project', project.slug)
    onQueue({
      path: candidate.path,
      title,
      verdict,
      regenerates,
      form: fd,
      hasUploads: [...fd.values()].some((v) => typeof v !== 'string' && v.size > 0),
      commit: async () => {
        const res = await decide(null, fd)
        if (!res.ok) setError(res.error ?? 'Could not save this decision.')
        return res
      },
    })
  }, [verdict, checking, notes, replacing, draftPrompt, edits, regenerates, onQueue, candidate.path, title, shown])

  // Shortcuts belong to the visible stage only.
  useEffect(() => {
    if (!active) return
    function onKey(e: KeyboardEvent) {
      if (e.defaultPrevented || document.querySelector('[role=dialog]')) return
      if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
        e.preventDefault()
        submit()
        return
      }
      if (isTyping(e.target) || e.ctrlKey || e.metaKey || e.altKey) return
      if (e.key === 'a' || e.key === 'A') { e.preventDefault(); choose('accepted') }
      if (e.key === 'd' || e.key === 'D') { e.preventDefault(); deny() }
      if ((e.key === 'm' || e.key === 'M') && isFinal) { e.preventDefault(); modify() }
      if (e.key === 'x' || e.key === 'X') { e.preventDefault(); choose('discarded') }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [active, submit, choose, deny, modify, isFinal])

  // A stage that is not on screen must not keep playing.
  useEffect(() => {
    if (!active) root.current?.querySelectorAll('video').forEach((v) => v.pause())
  }, [active])

  // Compare: both players driven together.
  const left = useRef<HTMLVideoElement>(null)
  const right = useRef<HTMLVideoElement>(null)
  const both = (fn: (v: HTMLVideoElement) => void) => [left.current, right.current].forEach((v) => v && fn(v))

  // Whatever would make a draft's images or sound stop matching means a new 1080p from scratch, never the
  // draft finished. A note on an accepted draft is only a remark: the tick decides, not the note.
  const changedWhy =
    edits.changed ? 'The references changed'
      : edits.uploads.length > 0 ? 'An image was added'
        : isVideoJob && sound !== !wasSilent ? 'The sound setting changed'
          : null
  // Set when the 1080p cannot be this exact draft (another provider, an ordinary 480p, expired, finished before).
  const ownNote = newGenerationNote(shown, recordProvider(s), draftInfo(s), ownFinals.length, undefined, ownRes)
  const newNote = s.stage === 'draft' ? ownNote : null
  const comparingNote = comparing && newGenerationNote(shown, comparing.provider, comparing.draftInfo, finalsFor(comparing.jobId, comparing.finals).length)
  const canFinish = verdict === 'accepted' && s.stage === 'draft' && Boolean(s.hfDraft) && !newNote
  const finishTick = finishTouched ? finish : !hasOther
  const queuesDraft = verdict === 'accepted' && s.stage === 'draft'
  // Accept queues a 1080p of this draft unless another attempt carries it and the box is off: then none at all.
  const skipFinal = queuesDraft && hasOther && !finishTick
  const queuesThis = queuesDraft && !skipFinal
  const finishing = canFinish && finishTick && changedWhy === null

  const costLine = (() => {
    if (!verdict) return null
    const free = shown === 'api' ? 'Nothing is charged.' : 'No credits.'
    if (verdict === 'discarded') return `Out of Review, kept in _discarded. Nothing is filed or generated. ${free}`
    if (verdict === 'denied' && !requeue) return `Nothing is generated. ${free}`
    if (verdict === 'denied') {
      if (isFinal && redo === 'draft') {
        return `Rejects this ${s.params?.resolution ?? '1080p'} and tries again as a cheap draft · ${estimateText(ctx.cost.draft)}`
      }
      if (isFinal) return `Runs this ${s.params?.resolution ?? '1080p'} again with your changes · ${estimateText(ctx.cost.regenerate)}`
      return `Regenerates this ${s.stage ?? 'job'} · ${estimateText(ctx.cost.regenerate)}`
    }
    if (skipFinal) return `Attempt ${ctx.attemptNumber}: approved as a draft only. No final of it, ${shown === 'api' ? 'nothing charged' : 'no credits'}.`
    if (s.stage === 'draft') {
      const price = estimateText(ownCost)
      // Higgsfield prices the finish like a fresh 1080p (checked with `generate cost`), so the figure is the same.
      if (finishing) return ownCost ? `Priced like any ${sizeText(ownRes)} of this length · ${price}` : `The price is checked before it runs, and it waits if it is over your limits`
      return `A new ${sizeText(ownRes)} generation · ${price}`
    }
    return `Files the shot. ${free}`
  })()

  return (
    <div ref={root} className={cn('grid gap-10 lg:grid-cols-[minmax(0,1fr)_360px] xl:grid-cols-[minmax(0,1fr)_400px] xl:gap-12 2xl:grid-cols-[minmax(0,1fr)_460px]', !active && 'hidden')}>
      {/* ------------------------------------------------ what is being judged */}
      <div className="min-w-0 space-y-10">
        <header>
          <div className="eyebrow text-faint">
            {[ctx.episode, ctx.scene, ctx.shot, s.variant].filter(Boolean).join('  /  ') || s.target}
          </div>
          <div className="mt-4 flex flex-wrap items-baseline gap-x-6 gap-y-2">
            <h2 className="font-display text-[52px] leading-[0.95] text-fg">{title}</h2>
            {ctx.beats.length > 0 && (
              <p className="text-[15px] text-muted">
                {ctx.beats.map((b, n) => (
                  <span key={n}>
                    {n > 0 && <span className="px-2.5 text-faint">→</span>}
                    {b}
                  </span>
                ))}
              </p>
            )}
          </div>
          {s.stage === 'draft' && <DraftDeadline draft={recordProvider(s)} info={draftInfo(s)} made={ownFinals.length} className="mt-4" />}
          <div className="mt-5 flex flex-wrap items-center gap-2 text-xs text-muted">
            {uploaded && <Badge>uploaded video · {uploaded.width}×{uploaded.height}</Badge>}
            {s.stage && !asIs && (
              <Badge tone={s.stage === 'draft' ? 'accent' : 'good'}>{s.stage !== 'draft' ? 'final' : recordProvider(s) === 'api' && !s.hfDraft ? '480p, not a Higgsfield draft' : 'draft'}</Badge>
            )}
            {ctx.attemptNumber > 1 && <Badge>attempt {ctx.attemptNumber}</Badge>}
            {ctx.attemptFrom !== null && <Badge tone="accent">branched from attempt {ctx.attemptFrom}</Badge>}
            {ownFinals.length > 0 && <FinalBadges finals={ownFinals} resolution={regenCfg.videoFinalResolution} />}
            {upscaled && <Badge tone="upscale">{upscaled.from ? `upscaled copy · ${upscaled.from} to ${sizeText(s.params?.resolution ?? '4k')}` : `upscaled copy · ${sizeText(s.params?.resolution ?? '4k')}`}{upscaled.tool ? ` · ${toolLabel(upscaled.tool)}` : ''}</Badge>}
            {upscaled?.ranAs && <Badge tone="bad">Topaz ran {upscaled.ranAs} instead of the mode chosen</Badge>}
            {upscaled?.soundLost && <Badge tone="bad">came back without sound</Badge>}
            {s.stage === 'final' && s.finalVersion && (
              <Badge tone="good">{s.convertedFrom ? 'finished draft' : 'new video'} · {sizeText(String(s.params?.resolution ?? '1080p'))} v{s.finalVersion} · from attempt {s.fromAttempt ?? [...ctx.history, ...ctx.later].find((e) => e.jobId === s.parentJobId)?.number ?? '?'}</Badge>
            )}
            {ctx.canFinalize && (
              <Button type="button" size="sm" tone={pick?.jobId === s.jobId ? 'accent' : 'outline'} onClick={pickOwn} className="h-6" title="Without deciding it here">
                <FinalIcon finishes={!ownNote} className="size-3" /> {makeFinalLabel(`attempt ${ctx.attemptNumber}`, ownFinals.length, regenCfg.videoFinalResolution, !ownNote)}
              </Button>
            )}
            {isVideoJob && wasSilent && <Badge tone="muted">silent</Badge>}
            <span className="ml-1 font-mono text-muted">{uploaded ? uploaded.originalName : s.model}</span>
            <span className="text-faint">·</span>
            <span className="font-mono text-faint">{s.jobId}</span>
          </div>
        </header>

        {/* Other takes of this same plan waiting too: one plan, one page; switch between them here. */}
        {siblings.length > 1 && (
          <div className="flex flex-wrap items-center gap-2 rounded-lg border border-accent/30 bg-accent/[0.05] px-3 py-2 text-[12.5px]">
            <span className="text-muted">{siblings.length} takes waiting in this plan:</span>
            {siblings.map((x) => (
              <button
                key={x.path}
                type="button"
                onClick={() => onOpen?.(x.path)}
                aria-current={x.here ? 'true' : undefined}
                className={cn(
                  'focus-ring h-7 cursor-pointer rounded-md border px-2.5 transition-colors',
                  x.here ? 'border-fg bg-fg text-ink' : x.upscaled ? 'border-upscale/50 text-upscale hover:border-upscale' : 'border-edge-strong text-fg/90 hover:border-[#505050] hover:bg-white/[0.04] hover:text-fg',
                )}
              >
                Attempt {x.number}
                {x.upscaled ? ` · 4K upscaled · ${x.upscaled}` : x.stage === 'final' ? ' · final' : x.stage === 'draft' ? ' · draft' : ''}
                {x.finals?.length ? ` · ${finalsSummary(x.finals, regenCfg.videoFinalResolution)}` : ''}
                {x.from !== null ? ` · branched from attempt ${x.from}` : ''}
              </button>
            ))}
          </div>
        )}

        {pickNow && pick && (
          <FinalPickBanner
            pick={pickNow}
            resolution={pickRes}
            choices={pickChoices}
            onResolution={setFinalRes}
            onCancel={() => { setPick(null); setFinalRes(''); setFinishTouched(false) }}
            onSent={(jobId) => { markSent(jobId, pick.number, pick.made, pickRes); setPick(null); setFinalRes('') }}
          />
        )}

        {comparing?.video ? (
          <div>
            <div className="grid gap-3 md:grid-cols-2">
              <Player path={comparing.video} videoRef={left} label={`Attempt ${comparing.number} · ${comparing.verdict ?? 'not reviewed'}`} />
              <Player path={candidate.path} videoRef={right} label={`Attempt ${ctx.attemptNumber} · now`} />
            </div>
            <div className="mt-4 flex flex-wrap items-center gap-2">
              <Button type="button" size="sm" tone="outline" onClick={() => both((v) => { v.currentTime = 0; void v.play() })}>
                <Play aria-hidden className="size-3.5" /> Play both from start
              </Button>
              <Button type="button" size="sm" tone="outline" onClick={() => both((v) => v.pause())}>
                <Pause aria-hidden className="size-3.5" /> Pause both
              </Button>
              {comparing.canFinalize && (
                <Button type="button" size="sm" tone={pick?.jobId === comparing.jobId ? 'accent' : 'outline'} onClick={() => pickEntry(comparing)}>
                  <FinalIcon finishes={!comparingNote} /> {makeFinalLabel(`attempt ${comparing.number}`, finalsFor(comparing.jobId, comparing.finals).length, regenCfg.videoFinalResolution, !comparingNote)}
                </Button>
              )}
              {ctx.canFinalize && (
                <Button type="button" size="sm" tone={pick?.jobId === s.jobId ? 'accent' : 'outline'} onClick={pickOwn}>
                  <FinalIcon finishes={!ownNote} /> {makeFinalLabel(`attempt ${ctx.attemptNumber}`, ownFinals.length, regenCfg.videoFinalResolution, !ownNote)}
                </Button>
              )}
              <span className="text-xs text-muted">Attempt {comparing.number}:</span>
              <FinalBadges finals={finalsFor(comparing.jobId, comparing.finals)} resolution={regenCfg.videoFinalResolution} />
              <Button type="button" size="sm" tone="ghost" onClick={() => setComparing(null)} className="ml-auto">
                <X aria-hidden className="size-3.5" /> Close compare
              </Button>
            </div>
          </div>
        ) : seen ? (
          <div className="space-y-3">
            <Player path={candidate.path} />
            {isVideo(candidate.path) && !upscaled && <UpscaleButton byteplusKey={byteplusKey} hfJobId={candidate.hfJobId} take={candidate.take} resolution={s.params?.resolution ?? null} views={item.upscales} waiting={siblings.filter((x) => x.upscaled)} onOpen={onOpen} finishFirst={finishInstead({ stage: s.stage, hfDraft: Boolean(s.hfDraft), expiresAt: s.draftExpiresAt ?? null, finals: ownFinals.length })} />}
          </div>
        ) : (
          <div className="aspect-video w-full rounded-xl border border-edge bg-black" />
        )}

        {!uploaded && <ReferenceEditor
          edits={edits}
          catalog={catalog}
          refsEditable={refsEditable}
          lockedReason={lockedReason}
          plate={item.plate}
        />}

        <AttemptHistory history={ctx.history} later={ctx.later} comparing={comparing?.key ?? null} onCompare={setComparing} catalog={catalog} cfg={regenCfg} prices={prices} finalsFor={(e) => finalsFor(e.jobId, e.finals)} pickedJobId={pick?.jobId ?? null} onPickFinal={pickEntry} />

        {!uploaded && <Disclosure summary="Full prompt sent to the model">
          <pre className="scroll-pane max-h-80 rounded-xl border border-edge bg-sunken p-5 font-mono text-xs leading-[1.7] whitespace-pre-wrap text-fg/80">
            {s.prompt}
          </pre>
        </Disclosure>}
      </div>

      {/* ------------------------------------------------ the decision */}
      <aside className="lg:sticky lg:top-[calc(var(--sticky-h,9rem)+1.5rem)] lg:self-start">
        <Card className="p-6">
          <div className="mb-5 flex items-center justify-between">
            <span className="eyebrow text-muted">Verdict</span>
            <span className="font-mono text-[11px] text-faint">{upscaled ? 'upscaled copy' : uploaded ? 'uploaded video' : s.stage === 'final' ? 'final render' : 'draft'}</span>
          </div>
          <form
            ref={form}
            onSubmit={(e) => {
              e.preventDefault()
              void submit()
            }}
          >
            <input type="hidden" name="candidate" value={candidate.path} />
            <input type="hidden" name="verdict" value={verdict ?? ''} />
            {isFinal && verdict === 'denied' && <input type="hidden" name="regenStage" value={redo} />}

            <div className={cn('grid gap-2', isFinal ? 'grid-cols-3' : 'grid-cols-2')}>
              {(isFinal ? (['accepted', 'modify', 'denied'] as const) : (['accepted', 'denied'] as const)).map((v) => {
                const on = v === 'accepted' ? verdict === 'accepted'
                  : v === 'modify' ? verdict === 'denied' && redo === 'final'
                    : verdict === 'denied' && (!isFinal || redo === 'draft')
                const tone = v === 'accepted' ? 'fg' : v === 'modify' ? 'accent' : 'bad'
                return (
                  <button
                    key={v}
                    type="button"
                    aria-pressed={on}
                    title={v === 'modify' ? 'Run this 1080p again with your changes' : v === 'denied' && isFinal ? 'Reject it and try again as a cheap draft' : undefined}
                    onClick={() => (v === 'modify' ? modify() : v === 'denied' ? deny() : choose(v))}
                    className={cn(
                      'focus-ring relative flex h-12 cursor-pointer items-center justify-center gap-2.5 rounded-lg border text-sm font-medium transition-colors duration-150',
                      on
                        ? tone === 'fg' ? 'border-fg text-ink' : tone === 'accent' ? 'border-accent text-accent' : 'border-bad/50 text-bad'
                        : 'border-edge-strong text-fg/80 hover:border-[#505050] hover:bg-white/[0.04] hover:text-fg',
                    )}
                  >
                    {on && (
                      <motion.span
                        aria-hidden
                        layoutId={pillId}
                        transition={SPRING_SNAPPY}
                        className={cn('absolute inset-0 rounded-[7px]', tone === 'fg' ? 'bg-fg' : tone === 'accent' ? 'bg-accent/12' : 'bg-bad/12')}
                      />
                    )}
                    <span className="relative">{v === 'accepted' ? 'Accept' : v === 'modify' ? 'Modify' : 'Deny'}</span>
                    <span className="relative">
                      <Kbd className={cn(on && (tone === 'fg' ? 'border-ink/20 text-ink/55' : tone === 'accent' ? 'border-accent/30 text-accent/70' : 'border-bad/30 text-bad/70'))}>
                        {v === 'accepted' ? 'A' : v === 'modify' ? 'M' : 'D'}
                      </Kbd>
                    </span>
                  </button>
                )
              })}
            </div>

            {/* The quiet third way out: no note, nothing filed, nothing generated. */}
            <button
              type="button"
              aria-pressed={verdict === 'discarded'}
              onClick={() => choose('discarded')}
              className={cn(
                'focus-ring mx-auto mt-3 flex cursor-pointer items-center gap-2 rounded px-2 py-1 text-xs transition-colors duration-150',
                verdict === 'discarded' ? 'text-fg' : 'text-faint hover:text-fg',
              )}
            >
              <Trash2 aria-hidden className="size-3" /> Discard
              <Kbd className="h-4 min-w-4 text-[9px]">X</Kbd>
            </button>

            <AnimatePresence initial={false}>
              {verdict ? (
                <motion.div
                  key="fields"
                  initial={{ height: 0, opacity: 0 }}
                  animate={{ height: 'auto', opacity: 1 }}
                  exit={{ height: 0, opacity: 0 }}
                  transition={{ duration: 0.22, ease: EASE }}
                >
                  <div className="space-y-5 pt-6">
                    {verdict !== 'discarded' && (<>
                    {replacing !== null && (
                      <div className="space-y-3">
                        {/* Deny + regenerate: add a note to the old prompt, or write the prompt again. */}
                        <input type="hidden" name="promptMode" value={promptMode} />
                        <Segmented
                          aria-label="How the regeneration is told what to fix"
                          value={promptMode}
                          onChange={setPromptMode}
                          options={[['note', 'Add a note'], ['replace', 'Replace the prompt']] as const}
                          className="w-full [&>button]:flex-1"
                        />
                        {replacing && (
                          <Field label="The new prompt. The regeneration uses this alone; earlier notes are dropped.">
                            <MentionTextarea
                              name="prompt"
                              rows={12}
                              dir="auto"
                              value={draftPrompt}
                              onChange={setDraftPrompt}
                              options={mentionOptions}
                              sameRef={sameRef}
                              className="scroll-pane max-h-[45vh] overflow-y-auto text-start font-mono text-[12px] leading-relaxed"
                              placeholder="The whole prompt for the next attempt. Type @ to point at a reference."
                            />
                          </Field>
                        )}
                      </div>
                    )}
                    {noteIsLong && (
                      <div className="space-y-2 rounded-md border border-accent/40 bg-accent/[0.06] px-3 py-2.5 text-xs leading-relaxed text-fg/90">
                        <p>This looks like a whole prompt. Use it as the new prompt instead?</p>
                        <Button
                          type="button"
                          size="sm"
                          tone="outline"
                          onClick={() => { setDraftPrompt(notes.trim()); setNotes(''); setPromptMode('replace') }}
                        >
                          Use it as the new prompt
                        </Button>
                      </div>
                    )}
                    {noteIsPrompt && (
                      <div className="space-y-2 rounded-md border border-accent/40 bg-accent/[0.06] px-3 py-2.5 text-xs leading-relaxed text-fg/90">
                        <p>
                          This note reads as a whole prompt. A note is added <em>under</em> the old prompt, which would
                          still lead — so it is sent as the new prompt instead. Use “Replace the prompt” to see and
                          edit it as one.
                        </p>
                        <Button
                          type="button"
                          size="sm"
                          tone="outline"
                          onClick={() => { setDraftPrompt(notes.trim()); setNotes(''); setPromptMode('replace') }}
                        >
                          Move it to the new prompt
                        </Button>
                      </div>
                    )}
                    <Field label={
                      verdict !== 'denied' ? 'Why did this one work? (optional)'
                        : asIs ? 'What is wrong with it?'
                        : replacing ? 'What was wrong? (optional, kept for Learnings)'
                          : isFinal && redo === 'final' ? 'What should change? This becomes the fix.'
                            : 'What is wrong? This becomes the fix.'
                    }>
                      <MentionTextarea
                        name="notes"
                        rows={5}
                        dir="auto"
                        value={notes}
                        onChange={setNotes}
                        options={mentionOptions}
                        sameRef={sameRef}
                        className="text-start"
                        placeholder={
                          verdict === 'denied'
                            ? 'Farsi or English. Type @ to point at a reference.'
                            : 'Optional. Farsi or English. Type @ to point at a reference.'
                        }
                      />
                    </Field>

                    <Field label="Tags">
                      <Input name="tags" dir="auto" value={tags} onChange={(e) => setTags(e.target.value)} className="text-start" placeholder="lighting, wrong location, silhouette" />
                    </Field>
                    </>)}

                    {verdict === 'denied' && !asIs && (
                      <Checkbox name="requeue" checked={requeue} onChange={(e) => setRequeue(e.target.checked)} label={isFinal && redo === 'draft' ? (replacing ? 'Try again as a draft with the new prompt' : 'Try again as a draft with this note applied') : isFinal ? (replacing ? 'Run the 1080p again with the new prompt' : 'Run the 1080p again with this note applied') : replacing ? 'Regenerate with the new prompt' : 'Regenerate with this note applied'} />
                    )}

                    {isVideoJob && regenerates && (
                      <div className="space-y-1.5">
                        <Checkbox
                          name="sound"
                          checked={sound}
                          onChange={(e) => setSound(e.target.checked)}
                          label={verdict === 'denied' ? 'Sound on the regeneration' : 'Sound on the final'}
                        />
                        <p className="text-xs text-faint">
                          {wasSilent ? 'This take was generated silent.' : 'This take was generated with sound.'}
                        </p>
                      </div>
                    )}

                    {(canFinish || (queuesDraft && hasOther)) && (
                      <div className="space-y-1.5">
                        <Checkbox checked={finishTick} onChange={(e) => { setFinish(e.target.checked); setFinishTouched(true) }} label={canFinish ? 'Finish this exact draft' : `Also make a ${sizeText(ownRes)} of attempt ${ctx.attemptNumber}`} />
                        {skipFinal && <input type="hidden" name="final" value="off" />}
                        {!finishTick && !skipFinal && <input type="hidden" name="convert" value="off" />}
                        <p className="text-xs leading-relaxed text-faint">
                          {skipFinal
                            ? `Off because attempt ${pickOther?.number ?? otherFinal?.number} is the one being finished. Tick it only if you also want attempt ${ctx.attemptNumber} in ${sizeText(ownRes)} (a second paid generation).`
                            : finishing
                            ? (notes.trim() ? `Your note is kept in the review log; it is not applied to the ${sizeText(ownRes)}.` : 'Untick it to make a new video from the same prompt instead.')
                            : changedWhy
                              ? `${changedWhy}, so a new ${sizeText(ownRes)} video is made instead.`
                              : `A new ${sizeText(ownRes)} video is made from the same prompt and images.`}
                        </p>
                      </div>
                    )}

                    {queuesThis && (
                      <>
                        <FinalResolutionChoice choices={ownChoices} value={ownRes} onChange={setFinalRes} />
                        {ownRes !== ownChoices[0] && ownChoices.length > 1 && <input type="hidden" name="finalResolution" value={ownRes} />}
                      </>
                    )}

                    {(hasOther || queuesDraft) && (
                      <FinalTarget
                        thisNumber={ctx.attemptNumber}
                        thisCost={ownCost}
                        thisDraft={recordProvider(s)}
                        thisInfo={draftInfo(s)}
                        thisMade={ownFinals.length}
                        queuesThis={queuesThis}
                        pick={pickOther}
                        other={otherFinal}
                        resolution={pickOther ? pickRes : ownRes}
                        finishes={finishing}
                        onCancel={() => { setPick(null); setFinalRes(''); setFinishTouched(false) }}
                        onSent={(jobId) => { markSent(jobId, pickOther!.number, pickOther!.made, pickRes); setPick(null); setFinalRes('') }}
                      />
                    )}

                    {costLine && (
                      <p className="flex items-start gap-2.5 border-t border-edge pt-4 text-xs leading-relaxed text-muted">
                        <Coins aria-hidden strokeWidth={1.75} className="mt-px size-3.5 shrink-0 text-fg/70" />
                        {costLine}
                      </p>
                    )}
                  </div>
                </motion.div>
              ) : (
                <motion.p
                  key="hint"
                  initial={{ opacity: 0 }}
                  animate={{ opacity: 1 }}
                  exit={{ opacity: 0 }}
                  className="pt-6 pb-1 text-center font-display text-xl text-muted italic"
                >
                  Watch it, then choose.
                </motion.p>
              )}
            </AnimatePresence>

            {error && (
              <p className="mt-5 rounded-md border border-bad/35 bg-bad/8 px-3.5 py-2.5 text-[13px] leading-relaxed text-bad" dir="auto">
                {error}
              </p>
            )}

            <Button
              type="submit"
              tone={verdict === 'accepted' ? 'good' : verdict === 'denied' ? 'bad' : 'outline'}
              disabled={!verdict}
              pending={checking}
              pendingLabel="Checking"
              className="mt-6 h-11 w-full"
            >
              {verdict === 'accepted' ? (skipFinal ? `Accept attempt ${ctx.attemptNumber} (draft only, no final)` : s.stage === 'draft' ? `Accept and ${finishing ? 'finish' : 'make a new video'} in ${sizeText(ownRes)}` : 'Accept') : verdict === 'denied' ? 'Deny' : verdict === 'discarded' ? 'Discard' : 'Choose Accept or Deny'}
              {verdict && (
                <Kbd className={cn('ml-1.5', verdict === 'accepted' ? 'border-ink/20 text-ink/55' : verdict === 'denied' && 'border-bad/30 text-bad/70')}>
                  Ctrl ↵
                </Kbd>
              )}
            </Button>

            {(verdict || notes || tags || edits.changed || edits.uploads.length > 0) && (
              <button
                type="button"
                onClick={() => { setVerdict(null); setNotes(''); setTags(''); setRequeue(!asIs); setSound(true); setPromptMode('note'); setRedo('draft'); setFinish(true); setFinishTouched(false); setFinalRes(''); setDraftPrompt(startPrompt); setError(null); edits.reset() }}
                className="focus-ring mx-auto mt-4 flex cursor-pointer items-center gap-1.5 rounded text-xs text-faint transition-colors duration-150 hover:text-fg"
              >
                <RotateCcw aria-hidden className="size-3" /> Start over
              </button>
            )}
          </form>
        </Card>

        <p className="mt-4 flex flex-wrap items-center justify-center gap-x-4 gap-y-2 text-[11px] text-faint">
          <span><Kbd>A</Kbd> accept</span>
          <span><Kbd>D</Kbd> deny</span>
          <span><Kbd>X</Kbd> discard</span>
          <span><Kbd>J</Kbd> <Kbd>K</Kbd> next / previous</span>
          <span><Kbd>Ctrl ↵</Kbd> submit</span>
        </p>
      </aside>
    </div>
  )
}
