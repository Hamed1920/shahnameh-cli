import fs from 'node:fs/promises'
import path from 'node:path'
import { CODE, P, ROOT, appendJsonl, currentShotId, isShotId, log, readJsonl, rel, usedShotIds } from './project.mjs'
import { newJobId } from './batch.mjs'
import { mp4Info, sizeName } from './mp4.mjs'
import { NEXT_SCENE_RX, assignScenes } from './scenes.mjs'

/**
 * "Upload a video" on Review: a finished video from outside the panel (or an old render saved from
 * it) becomes a take of a plan, waiting on Review like any other. From there it is upscaled, accepted
 * or denied with the buttons that are already there. Nothing is generated and nothing is spent.
 *
 *   video.upload   { file, originalName, target: a shot in use or NEXT/EPnnn, label? }
 *
 * It gets a queue record so that its shot number is held and its plan's history counts it. That record
 * carries `uploaded` and is never run: it is marked done here, and the drain loop passes over it.
 */

const REQ_RX = /^jr_[a-z0-9]{4,40}$/
const EXT = ['.mp4', '.mov']
const exists = (p) => fs.access(p).then(() => true, () => false)

/** The folder in _staging an upload's take lives in; also what stands for its Higgsfield job id. */
export const uploadTakeId = (reqId) => `upload-${reqId}`

export function videoUploadHandlers({ fail, emit }) {
  return {
    async 'video.upload'(req, { state, dry }) {
      if (!REQ_RX.test(String(req.id))) fail('bad request id')
      const dir = path.join(P.uploads, req.id)
      const src = path.join(ROOT, String(req.file ?? ''))
      if (path.dirname(src) !== dir) fail(`${req.file} is not this request's upload`)
      // A refusal leaves nothing behind: the copy in _uploads is this request's own.
      const refuse = async (why) => { if (!dry) await fs.rm(dir, { recursive: true, force: true }).catch(() => {}); fail(why) }
      const ext = path.extname(src).toLowerCase()
      if (!EXT.includes(ext)) await refuse('only an MP4 or MOV video can be uploaded here')

      const takeId = uploadTakeId(req.id)
      const takeDir = path.join(P.staging, takeId)
      const dest = path.join(takeDir, `T01${ext}`)
      const queue = await readJsonl(P.queue)
      // A run that stopped half way (a crash) is picked up with the number it already took.
      let job = queue.find((q) => q.uploaded?.requestId === req.id)
      const at = (await exists(src)) ? src : job && (await exists(dest)) ? dest : null
      if (!at) await refuse('the uploaded video is not there any more; upload it again')
      const info = await mp4Info(at)
      if (!info?.width || !info?.height) await refuse('that file could not be read as a video')

      if (!job) {
        const used = await usedShotIds()
        let target = String(req.target ?? '')
        if (NEXT_SCENE_RX.test(target)) {
          target = assignScenes([{ key: 'u', targetId: target }], used, CODE).get('u')
        } else {
          // Never a number made up from what was typed: a shot already in use, or the next free one.
          if (!isShotId(target)) await refuse(`'${target}' is not a shot`)
          target = await currentShotId(target)
          if (!used.some((id) => id === target || id.startsWith(`${target}_`))) await refuse(`${target} is not a shot of this project; upload it as a new one`)
        }
        if (dry) { await log(`DRY-RUN would bring ${req.originalName ?? rel(src)} in as a take of ${target}`); return }
        const label = [...queue].reverse().find((q) => q.target === target && q.label)?.label ?? (String(req.label ?? '').trim().slice(0, 60) || null)
        job = {
          jobId: newJobId(), parentJobId: null, attempt: 1, stage: 'final', target, variant: 'V01', model: 'upload',
          prompt: '', basePrompt: '', params: { resolution: sizeName(info) }, refs: [], revisionNotes: [], label,
          uploaded: { requestId: req.id, originalName: String(req.originalName ?? '').slice(0, 200), width: info.width, height: info.height },
          enqueuedAt: new Date().toISOString(), enqueuedBy: 'panel:upload',
        }
        await appendJsonl(P.queue, job)
      } else if (dry) return

      await fs.mkdir(takeDir, { recursive: true })
      if (at === src) await fs.rename(src, dest)
      // Last: Review shows a take only once this is there.
      await fs.writeFile(path.join(takeDir, 'job.json'), JSON.stringify({
        jobId: job.jobId, parentJobId: null, hfJobId: takeId, attempt: 1, stage: 'final', label: job.label,
        target: job.target, isShot: true, variant: job.variant, model: job.model, prompt: '', basePrompt: '', revisionNotes: [],
        params: job.params, refs: [], uploaded: job.uploaded, createdAt: job.enqueuedAt, costCredits: null,
        candidates: [{ file: `T01${ext}`, take: 'T01', resultUrl: '' }],
      }, null, 2))
      if (!state.processedJobs.includes(job.jobId)) state.processedJobs.push(job.jobId)
      await fs.rm(dir, { recursive: true, force: true }).catch(() => {})
      await emit({ batchId: null, reqId: req.id, event: 'uploaded', target: job.target, jobId: job.jobId })
      await log(`UPLOADED ${job.uploaded.originalName} (${info.width}x${info.height}) -> ${rel(dest)} as a take of ${job.target}`)
    },
  }
}
