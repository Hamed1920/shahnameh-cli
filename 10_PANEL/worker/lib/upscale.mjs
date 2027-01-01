import fs from 'node:fs/promises'
import path from 'node:path'
import { P, ROOT, appendJsonl, currentShotId, log, readJsonl, rel } from './project.mjs'
import { newJobId } from './batch.mjs'
import { requestOwners } from './machine.mjs'
import { modelEntry } from './model-schema.mjs'
import { loadCatalog } from './models.mjs'
import { sameAmount } from './money.mjs'
import { mp4Info } from './mp4.mjs'
import { providerOf } from './provider-setting.mjs'
import { getProvider } from './providers/index.mjs'

/**
 * The Upscale button on Review: the take on screen, enlarged to 4k by one of Higgsfield's
 * upscalers. The video itself goes in and comes back larger; nothing is ever generated from a
 * prompt here, so a take that cannot be upscaled is refused with the reason, never made again.
 *
 *   upscale.price    what it would cost. Free (`generate cost`); nothing queued.
 *   upscale.approve  the priced button, clicked: queues it. It passes the same ceilings, lock
 *                    and slots as every other job (worker.mjs).
 *
 * CLI only: the Higgsfield API has no upscaler. The result comes back to Review as its own take.
 */

const HF_RX = /^[A-Za-z0-9_-]{4,80}$/
const TAKE_RX = /^T\d{2}$/
const VIDEO_RX = /\.(mp4|mov|m4v|webm)$/i
export const CLI_ONLY = 'The Higgsfield API has no upscaler; switch to the CLI to upscale'

/** The upscaler and its settings: worker/config.json `upscale`, or these. */
export function upscaleSettings(cfg) {
  const { model = 'bytedance_video_upscale', resolution = '4k', ...params } = cfg?.upscale ?? { model_version: 'standard', preset: 'aigc' }
  return { model, resolution, params }
}

/** Why the upscaler cannot be used, or null. It is not `usable` in the catalogue: that means "from a prompt". */
function toolProblem(entry, { model, resolution }) {
  if (!entry) return `the upscaler ${model} is not in Higgsfield's model list; press Refresh models on the Prompts page`
  const by = new Map(entry.params.map((p) => [p.name, p]))
  if (!by.has('video_references')) return `${model} does not take a video`
  const sizes = by.get('resolution')?.enum
  if (!sizes?.map(String).includes(resolution)) return `${model} does not upscale to ${resolution}`
  return null
}

/** Is it 4k already? By its real size where that can be read, else by what it was made at. */
export function alreadyLarge(info, resolution) {
  if (info?.width && info?.height) return Math.max(info.width, info.height) >= 3840 || Math.min(info.width, info.height) >= 2160
  return /^(4k|2160p)$/i.test(String(resolution ?? ''))
}

/** What the upscaler is sent for this video, or { error }. The frame rate is the video's own, never the tool's default. */
export function upscaleParams(entry, cfg, file, info) {
  const s = upscaleSettings(cfg)
  const error = toolProblem(entry, s)
  if (error) return { error }
  const has = new Set(entry.params.map((p) => p.name))
  const params = { resolution: s.resolution }
  for (const [k, v] of Object.entries(s.params)) if (has.has(k)) params[k] = v
  if (has.has('fps') && info?.fps) params.fps = Math.round(info.fps)
  return { model: s.model, params: { ...params, video_references: [file] } }
}

/**
 * A draft that can still be finished at full quality: that is what Accept is for, and enlarging the
 * rough version instead is always a mistake. The panel says the same (finishInstead, lib/upscale.ts).
 */
export function draftToFinish(sidecar, queue, now = Date.now()) {
  return sidecar.stage === 'draft' && sidecar.hfDraft === true
    && !(sidecar.draftExpiresAt && Date.parse(sidecar.draftExpiresAt) <= now)
    && !queue.some((q) => q.parentJobId === sidecar.jobId && q.stage === 'final' && !q.upscale)
}

/** The take a request names, still waiting on Review: { dir, file, sidecar }, or a refusal. */
async function takeOf(req, fail) {
  const hf = String(req.hfJobId ?? '')
  const take = String(req.take ?? '')
  if (!HF_RX.test(hf) || !TAKE_RX.test(take)) fail('bad take id')
  const dir = path.join(P.staging, hf)
  const sidecar = JSON.parse((await fs.readFile(path.join(dir, 'job.json'), 'utf8').catch(() => 'null')).replace(/^\uFEFF/, ''))
  const name = (await fs.readdir(dir).catch(() => [])).find((n) => n.startsWith(`${take}.`))
  if (!sidecar || !name) fail('that take is no longer waiting on Review')
  if (!VIDEO_RX.test(name)) fail('only a video can be upscaled')
  if (draftToFinish(sidecar, await readJsonl(P.queue))) fail('this is a draft, so it is finished, not upscaled: accept it on Review and choose 1080p or 4K')
  const file = path.join(dir, name)
  const info = await mp4Info(file)
  if (alreadyLarge(info, sidecar.params?.resolution)) fail('this video is already 4k')
  return { file, sidecar, info }
}

export function upscaleHandlers({ fail, emit, getCfg }) {
  const cliOnly = (req) => { if (providerOf(req) !== 'cli') fail(CLI_ONLY) }
  return {
    async 'upscale.price'(req) {
      cliOnly(req)
      const { file, info } = await takeOf(req, fail)
      const { model } = upscaleSettings(getCfg())
      const { error } = upscaleParams(modelEntry(loadCatalog('cli'), model), getCfg(), file, info)
      if (error) fail(error)
      await emit({ batchId: null, reqId: req.id, event: 'upscale.received' })
    },

    async 'upscale.approve'(req, { dry }) {
      cliOnly(req)
      const ask = (await readJsonl(P.jobRequests)).find((r) => r.type === 'upscale.price' && r.id === req.priceId)
      if (!ask) fail('that upscale was never priced')
      const priced = (await readJsonl(P.jobRequestResults)).find((e) => e.event === 'upscale.priced' && e.reqId === ask.id)
      if (!priced || priced.credits == null) fail('that upscale has no price, so it cannot run')
      if (!sameAmount({ unit: 'credits', value: Number(priced.credits) }, { unit: 'credits', value: Number(req.expectedTotal) })) {
        fail(`the price is ${priced.credits} credits, not ${req.expectedTotal}; press Upscale again`)
      }
      const queue = await readJsonl(P.queue)
      const before = queue.find((q) => q.upscale?.priceId === ask.id)
      if (before?.upscale.requestId === req.id) return // an approve retried after a crash
      if (before) fail(`this upscale is already queued as ${before.jobId}`)
      const { file, sidecar, info } = await takeOf(ask, fail)
      if (dry) { await log(`DRY-RUN would upscale ${ask.hfJobId}/${ask.take} (${priced.credits} credits)`); return }

      // Its own copy: the take may be accepted or denied, and so moved, while this waits its turn.
      const copy = path.join(P.uploads, req.id, `source${path.extname(file).toLowerCase()}`)
      await fs.mkdir(path.dirname(copy), { recursive: true })
      await fs.copyFile(file, copy)
      const { model, resolution } = upscaleSettings(getCfg())
      const jobId = newJobId()
      const prompt = sidecar.basePrompt ?? sidecar.prompt ?? ''
      await appendJsonl(P.queue, {
        jobId, provider: 'cli', parentJobId: sidecar.jobId, attempt: sidecar.attempt ?? 1, stage: 'final',
        target: await currentShotId(sidecar.target), variant: sidecar.variant, model,
        // What the picture was made from, kept for people to read. The upscaler is sent the video alone.
        prompt, basePrompt: prompt,
        params: { resolution, ...(sidecar.params?.aspect_ratio && { aspect_ratio: sidecar.params.aspect_ratio }), ...(sidecar.params?.duration && { duration: sidecar.params.duration }) },
        refs: [], revisionNotes: [], label: sidecar.label ?? null,
        upscale: {
          requestId: req.id, priceId: ask.id, hfJobId: ask.hfJobId, take: ask.take, file: rel(copy),
          from: sidecar.params?.resolution ?? null, ...(info && { hasAudio: info.hasAudio }),
        },
        priority: true,
        enqueuedAt: new Date().toISOString(), enqueuedBy: 'panel:upscale',
      })
      await emit({ batchId: null, reqId: req.id, event: 'queued', jobIds: { [sidecar.jobId]: jobId }, assigned: [], total: priced.credits })
      await log(`UPSCALE ${sidecar.jobId} -> ${jobId} to ${resolution} with ${model} (${priced.credits} credits)`)
    },
  }
}

const inFlight = new Set()
const told = new Map()

/** Price what was asked and not priced yet. No lock held: the CLI uploads the video to price it. */
export async function priceUpscales(state, { emit, cfg }) {
  const processed = new Set(state.processedRequests ?? [])
  const all = await readJsonl(P.jobRequests)
  const owner = requestOwners(all)
  const reqs = all.filter((r) => r.type === 'upscale.price' && processed.has(r.id) && owner(r) === 'mine')
  if (reqs.length === 0) return 0
  const events = await readJsonl(P.jobRequestResults)
  const settled = new Set(events.filter((e) => ['upscale.priced', 'upscale.error', 'rejected'].includes(e.event)).map((e) => e.reqId))
  const cli = getProvider('cli')
  let n = 0
  for (const req of reqs) {
    if (settled.has(req.id) || inFlight.has(req.id)) continue
    inFlight.add(req.id)
    const error = (reason) => emit({ batchId: null, reqId: req.id, event: 'upscale.error', reason })
    try {
      const ready = await cli.ready()
      if (!ready.ok) {
        // Not upscale.error: that settles it, and it is priced once the CLI works.
        if (told.get(req.id) !== ready.reason) await emit({ batchId: null, reqId: req.id, event: 'error', reason: `${ready.reason}; it is priced once that is fixed` })
        told.set(req.id, ready.reason)
        break
      }
      told.delete(req.id)
      const { file, info } = await takeOf(req, (m) => { throw new Error(m) })
      const entry = modelEntry(loadCatalog('cli'), upscaleSettings(cfg).model)
      const sent = upscaleParams(entry, cfg, file, info)
      if (sent.error) { await error(sent.error); continue }
      const { amount, error: why } = await cli.estimate(sent.model, sent.params, { entry })
      if (amount == null) { await error(why); continue }
      await emit({ batchId: null, reqId: req.id, event: 'upscale.priced', credits: amount.value })
      await log(`COST upscale ${req.hfJobId}/${req.take} ${sent.model} = ${amount.value} credits`)
      n++
    } catch (e) {
      await error(e.message)
    } finally {
      inFlight.delete(req.id)
    }
  }
  return n
}

/** A queued upscale as the worker sends it (planJob): the video and the settings, no prompt. */
export async function planUpscale(job, cfg) {
  if (providerOf(job) !== 'cli') return { skip: CLI_ONLY }
  const file = path.join(ROOT, job.upscale.file)
  if (!(await fs.access(file).then(() => true, () => false))) return { skip: `the video to upscale is not on this computer (${job.upscale.file})` }
  const entry = modelEntry(loadCatalog('cli'), job.model)
  const sent = upscaleParams(entry, { upscale: { ...cfg?.upscale ?? upscaleDefaults(), model: job.model, resolution: job.params.resolution } }, file, await mp4Info(file))
  return sent.error ? { skip: sent.error } : { model: sent.model, params: sent.params, entry }
}
const upscaleDefaults = () => upscaleSettings(null).params

/** The copy made for the job goes once it is no longer needed: after the take is in, or the failure is put away. */
export async function dropUpscaleSource(job) {
  if (!job?.upscale?.requestId) return
  await fs.rm(path.join(P.uploads, job.upscale.requestId), { recursive: true, force: true }).catch(() => {})
}

/** Did a video that had sound come back without it? Said on Review rather than left to be found out. */
export async function lostSound(job, file) {
  if (!job.upscale?.hasAudio) return false
  return (await mp4Info(file))?.hasAudio === false
}
