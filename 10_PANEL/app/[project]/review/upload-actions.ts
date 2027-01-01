'use server'

import fs from 'node:fs/promises'
import path from 'node:path'
import { gate, whoStamp } from '@/lib/actor'
import { appendJobRequest, newRequestId } from '@/lib/job-requests'
import { MAX_FOOTAGE_BYTES } from '@/lib/indexing'
import { toRelative } from '@/lib/paths'
import { requireProject } from '@/lib/projects'
import { revalidateProject } from '@/lib/revalidate'
import { sniffVideo } from '@/lib/uploads'
import { getUploadPlans } from '@/lib/video-upload'

/**
 * "Upload a video" on Review: the file goes to _uploads/<request id>/ and one line to
 * JOB_REQUESTS.jsonl. The worker numbers it, puts it on Review as a take and checks all of
 * this again (worker/lib/video-upload.mjs). Nothing is generated or spent.
 */
export async function uploadVideo(formData: FormData): Promise<{ ok: boolean; error?: string; id?: string }> {
  const g = await gate(String(formData.get('project') ?? ''), 'episode.write')
  if (!g.ok) return { ok: false, error: g.error }
  const pr = await requireProject(formData.get('project'))
  if (pr.structure === 'blocks') return { ok: false, error: 'This project works in blocks; a video cannot be uploaded to one here yet.' }

  const file = formData.get('file')
  if (!(file instanceof File) || file.size === 0) return { ok: false, error: 'The video did not arrive. Pick it again.' }
  if (file.size > MAX_FOOTAGE_BYTES) return { ok: false, error: `That video is larger than ${Math.round(MAX_FOOTAGE_BYTES / 1024 / 1024)} MB.` }
  const ext = path.extname(file.name).toLowerCase()
  if (ext !== '.mp4' && ext !== '.mov') return { ok: false, error: 'Only an MP4 or MOV video.' }

  const target = String(formData.get('target') ?? '')
  const plans = await getUploadPlans(pr)
  if (!plans.some((e) => target === `NEXT/${e.episode}` || e.shots.some((s) => s.id === target))) return { ok: false, error: 'Choose which plan this video belongs to.' }
  const label = String(formData.get('label') ?? '').trim().slice(0, 60)

  const bytes = Buffer.from(await file.arrayBuffer())
  if (!sniffVideo(bytes)) return { ok: false, error: `That file is not really ${ext.slice(1).toUpperCase()}.` }

  const id = newRequestId()
  const dir = path.join(pr.P.uploads, id)
  const dest = path.join(dir, `source${ext}`)
  try {
    // The file first: the worker must never see a request whose video is missing.
    await fs.mkdir(dir, { recursive: true })
    await fs.writeFile(dest, bytes)
    await appendJobRequest(pr, {
      id, ts: new Date().toISOString(), ...whoStamp(g.actor), type: 'video.upload',
      file: toRelative(pr.root, dest), originalName: file.name.slice(0, 200), target,
      ...(label && target.startsWith('NEXT/') && { label }),
    })
  } catch (e) {
    await fs.rm(dir, { recursive: true, force: true })
    return { ok: false, error: `Could not save the video: ${(e as Error).message}` }
  }
  revalidateProject(pr.slug)
  return { ok: true, id }
}
