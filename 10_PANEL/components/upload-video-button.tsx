'use client'

import { useRef, useState } from 'react'
import { FileVideo, Upload } from 'lucide-react'
import { uploadVideo } from '@/app/[project]/review/upload-actions'
import { useProject } from '@/components/project-context'
import { useToast } from '@/components/toast'
import { Button } from '@/components/ui/button'
import { Field, Input } from '@/components/ui/field'
import { Modal } from '@/components/ui/modal'
import { Select } from '@/components/ui/select'
import { cn } from '@/lib/cn'
import { shortEpisode } from '@/lib/episodes'
import { MAX_FOOTAGE_BYTES } from '@/lib/indexing'
import type { UploadPlans } from '@/lib/video-upload'

const mb = (n: number) => `${n < 10 * 1024 * 1024 ? (n / 1024 / 1024).toFixed(1) : Math.round(n / 1024 / 1024)} MB`

/**
 * Bring a finished video in as a take of a plan. It then waits on Review like any other, with the
 * Upscale box under it: that is the way to enlarge a video the panel no longer has waiting.
 */
export function UploadVideoButton({ plans, current, onSent }: {
  plans: UploadPlans[]
  /** The plan on screen, offered first. */
  current: string | null
  /** The request id, so the page can open the take when it arrives. */
  onSent: (id: string) => void
}) {
  const project = useProject()
  const toaster = useToast()
  const input = useRef<HTMLInputElement>(null)
  const [open, setOpen] = useState(false)
  const [file, setFile] = useState<File | null>(null)
  const [target, setTarget] = useState('')
  const [label, setLabel] = useState('')
  const [over, setOver] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  function start() {
    setFile(null); setLabel(''); setError(null)
    setTarget(plans.some((e) => e.shots.some((s) => s.id === current)) ? current! : '')
    setOpen(true)
  }
  function take(f: File | undefined) {
    if (!f) return
    if (!/\.(mp4|mov)$/i.test(f.name)) { setError('Only an MP4 or MOV video.'); return }
    if (f.size > MAX_FOOTAGE_BYTES) { setError(`That video is larger than ${mb(MAX_FOOTAGE_BYTES)}.`); return }
    setFile(f); setError(null)
  }
  async function send() {
    if (!file || !target) return
    setBusy(true); setError(null)
    const fd = new FormData()
    fd.set('project', project.slug)
    fd.set('target', target)
    fd.set('label', label)
    fd.set('file', file)
    const r = await uploadVideo(fd).catch((e: Error) => ({ ok: false, error: e.message, id: undefined }))
    setBusy(false)
    if (!r.ok || !r.id) { setError(r.error ?? 'The video did not upload.'); return }
    setOpen(false)
    onSent(r.id)
    toaster.show({ tone: 'good', title: 'Video uploaded. It opens here in a moment.' })
  }

  return (
    <>
      <Button type="button" size="sm" tone="outline" onClick={start}><Upload aria-hidden className="size-3.5" /> Upload a video</Button>
      <Modal
        open={open}
        title="Upload a video"
        onClose={() => { if (!busy) setOpen(false) }}
        footer={
          <div className="flex items-center justify-end gap-2">
            <Button type="button" tone="ghost" disabled={busy} onClick={() => setOpen(false)}>Cancel</Button>
            <Button type="button" tone="accent" disabled={!file || !target} pending={busy} pendingLabel="Uploading" onClick={() => void send()}>Upload</Button>
          </div>
        }
      >
        <div className="space-y-5">
          <p className="text-[13px] leading-relaxed text-muted">
            The video becomes a take on Review. Upscale it to 4K there with the blue Upscale box. Uploading is free.
          </p>
          <div
            onDragOver={(e) => { e.preventDefault(); setOver(true) }}
            onDragLeave={() => setOver(false)}
            onDrop={(e) => { e.preventDefault(); setOver(false); take(e.dataTransfer.files[0]) }}
            className={cn('grid place-items-center gap-2 rounded-lg border border-dashed px-4 py-7 text-center transition-colors', over ? 'border-accent bg-accent/[0.06]' : 'border-edge-strong')}
          >
            <FileVideo aria-hidden className="size-6 text-faint" />
            <p className="max-w-full text-[13px] [overflow-wrap:anywhere] text-fg">{file ? `${file.name} · ${mb(file.size)}` : 'Drop a video here, or'}</p>
            <Button type="button" size="sm" tone="outline" disabled={busy} onClick={() => input.current?.click()}>{file ? 'Choose another' : 'Choose a video'}</Button>
            <p className="text-[11.5px] text-faint">MP4 or MOV, up to {mb(MAX_FOOTAGE_BYTES)}</p>
            <input ref={input} type="file" accept="video/mp4,video/quicktime" aria-label="Video file" className="hidden" onChange={(e) => { take(e.target.files?.[0]); e.target.value = '' }} />
          </div>
          <Field label="Which plan is it?">
            <Select value={target} onChange={(e) => setTarget(e.target.value)} searchable aria-label="Which plan is it?">
              <option value="" disabled>Choose a plan</option>
              {plans.map((e) => (
                <optgroup key={e.episode} label={`${shortEpisode(e.episode)}${e.title ? ` · ${e.title}` : ''}`}>
                  <option value={`NEXT/${e.episode}`}>A new plan in {shortEpisode(e.episode)}</option>
                  {e.shots.map((s) => <option key={s.id} value={s.id}>{s.label}</option>)}
                </optgroup>
              ))}
            </Select>
          </Field>
          {target.startsWith('NEXT/') && (
            <Field label="Name of the new plan (optional)">
              <Input value={label} dir="auto" maxLength={60} onChange={(e) => setLabel(e.target.value)} placeholder="PLAN 12C" />
            </Field>
          )}
          {error && <p role="alert" className="text-[13px] text-bad" dir="auto">{error}</p>}
        </div>
      </Modal>
    </>
  )
}
