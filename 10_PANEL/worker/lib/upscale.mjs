import fs from 'node:fs/promises'
import path from 'node:path'
import { P, ROOT, appendJsonl, currentShotId, log, readJsonl, rel } from './project.mjs'
import { newJobId } from './batch.mjs'
import { requestOwners } from './machine.mjs'
import { modelEntry } from './model-schema.mjs'
import { loadCatalog } from './models.mjs'
import { amountOf, formatAmount, sameAmount, unitOf } from './money.mjs'
import { mp4Info } from './mp4.mjs'
import { providerOf } from './provider-setting.mjs'
import { providerForJob } from './providers/index.mjs'
import { fourK } from './providers/mediakit.mjs'

/**
 * The Upscale button on Review, and on Decided for an accepted video: the take on screen, enlarged to 4k by ByteDance's upscaler or Topaz
 * (the request's `tool`), through Higgsfield in CLI mode (credits) and by ByteDance's through BytePlus in API mode (dollars; Higgsfield's API has no
 * upscaler). Which one is the stamp of the request, and an approval runs where it was priced. The video itself goes in and comes back larger; nothing is ever generated from a
 * prompt here, so a take that cannot be upscaled is refused with the reason, never made again.
 *
 *   upscale.price    what it would cost. Free; nothing queued.
 *   upscale.approve  the priced button, clicked: queues it. It passes the same ceilings, lock
 *                    and slots as every other job (worker.mjs).
 *
 * The result comes back to Review as its own take; the video it was made from stays where it is.
 */

const HF_RX = /^[A-Za-z0-9_-]{4,80}$/
const TAKE_RX = /^T\d{2}$/
const VIDEO_RX = /\.(mp4|mov|m4v|webm)$/i

/**
 * What Higgsfield's Topaz costs, from its published price list: its CLI refuses to price topaz_video
 * ("does not support alpha v2 cost estimation", 1.2.5). Credits a second at 4k, rounded up: 4.04 s of Proteus
 * really cost 5 (2027-01-01). `model` is Topaz's own id, sent as `enhancement.model`: the shape Higgsfield gave
 * back for that run. Proteus is its default, so nothing is sent for it. topazRan() checks what really ran.
 */
const TOPAZ = {
  'topaz': { model: 'prob-4', rate: 1 },
  'topaz-artemis': { model: 'ahq-12', rate: 1 },
  'topaz-iris': { model: 'iris-2', rate: 1 },
  'topaz-rhea': { model: 'rhea-1', rate: 1 },
  'topaz-theia': { model: 'thf-4', rate: 1 },
  'topaz-gaia': { model: 'gcg-5', rate: 1 },
  'topaz-starlight': { model: 'slp-2.5', rate: 4 },
}
/** Topaz has been seen to queue for over an hour, and a result given up on is still charged. */
const TOPAZ_WAIT = '180m'

/** The tools of the Upscale box in CLI mode (UPSCALE_TOOLS, lib/upscale.ts). A request with none is the first. */
export const TOOLS = ['bytedance', 'bytedance-pro', ...Object.keys(TOPAZ)]
const toolOf = (record) => record?.tool ?? 'bytedance'

/** Higgsfield's upscaler and its settings: worker/config.json `upscale`, or these. */
export function upscaleSettings(cfg, tool = 'bytedance') {
  if (TOPAZ[tool]) return { model: 'topaz_video', resolution: '2160p', params: tool === 'topaz' ? {} : { enhancement: { model: TOPAZ[tool].model } } }
  if (tool === 'bytedance-pro') {
    const s = upscaleSettings(cfg)
    return { ...s, params: { ...s.params, model_version: 'pro' } }
  }
  const { model = 'bytedance_video_upscale', resolution = '4k', ...params } = cfg?.upscale ?? { model_version: 'standard', preset: 'aigc' }
  return { model, resolution, params }
}

/** BytePlus's settings: worker/config.json `api.upscale`, or these. The same ByteDance tool, so it goes by the same model name. */
export function byteplusSettings(cfg) {
  return { tool_version: 'standard', scene: 'aigc', ...cfg?.api?.upscale }
}
const BYTEPLUS_MODEL = 'bytedance_video_upscale'

/** The price of a tool Higgsfield does not price: { amount } from its published rate, or { error }; null when it is priced live. */
export function publishedPrice(tool, info) {
  if (!TOPAZ[tool]) return null
  if (!info?.duration) return { error: 'the length of this video could not be read, so Topaz cannot be priced' }
  return { amount: { unit: 'credits', value: Math.ceil(info.duration * TOPAZ[tool].rate) } }
}

/** The Topaz model that ran, when it is not the one asked for; null when it is, or the answer does not say. */
export function topazRan(job, raw) {
  const want = TOPAZ[job.upscale?.tool]?.model
  const ran = [raw].flat()[0]?.params?.enhancement?.model
  return want && ran && ran !== want ? ran : null
}

/** What BytePlus is sent for this video, or { error }. Without `fps` the video keeps its own. */
function byteplusParams(cfg, file, info) {
  if (!info?.duration || !info.fps) return { error: 'the length and size of this video could not be read, so it cannot be priced or upscaled' }
  if (Math.max(info.width, info.height) > 2560 || Math.min(info.width, info.height) > 1440) return { error: 'this video is larger than 2K, the most BytePlus upscales from' }
  return { model: BYTEPLUS_MODEL, params: { ...byteplusSettings(cfg), ...fourK(info), video_references: [file] } }
}

/** What the upscaler of this record's provider is sent: { model, params, entry } or { error }. */
function sentFor(provider, cfg, file, info, tool) {
  if (!TOOLS.includes(tool)) return { error: `unknown upscaler '${tool}'` }
  if (provider === 'api') return tool === 'bytedance' ? byteplusParams(cfg, file, info) : { error: 'this upscaler works only in CLI mode' }
  const entry = modelEntry(loadCatalog('cli'), upscaleSettings(cfg, tool).model)
  const sent = upscaleParams(entry, cfg, file, info, tool)
  return sent.error ? sent : { ...sent, entry }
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
  if (info?.width && info?.height) return Math.max(info.width, info.height) >= 3800 || Math.min(info.width, info.height) >= 2140
  return /^(4k|2160p)$/i.test(String(resolution ?? ''))
}

/** What the upscaler is sent for this video, or { error }. The frame rate is the video's own, never the tool's default. */
export function upscaleParams(entry, cfg, file, info, tool) {
  const s = upscaleSettings(cfg, tool)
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

/**
 * An accepted take, where it was filed (`file`, worked out by the panel's server): { file, sidecar }, or null.
 * Its record is the one it was made with; a take from another machine has only its queue line here.
 */
async function filedTake(req, sidecar) {
  const at = path.posix.normalize(String(req.file))
  const parts = at.split('/')
  // Only where accepted takes live: never outside the project, nor in another working folder.
  if (at !== req.file || path.isAbsolute(at) || at.includes('\\') || parts[0] === '..' || parts.some((s, i) => s.startsWith('_') && !(i === 1 && s === '_drafts'))) return null
  const record = sidecar ?? (await readJsonl(P.queue)).find((q) => q.jobId === req.jobId)
  const file = path.join(ROOT, at)
  return record && (await fs.access(file).then(() => true, () => false)) ? { file, sidecar: record } : null
}

/** In git, but its video was never fetched: what is on disk is a few lines of text about it. */
async function notDownloaded(file) {
  const fh = await fs.open(file, 'r')
  try {
    const head = Buffer.alloc(40)
    await fh.read(head, 0, 40, 0)
    return head.toString('latin1').startsWith('version https://git-lfs')
  } finally { await fh.close() }
}

/** The take a request names, waiting on Review or accepted and filed: { file, sidecar, info }, or a refusal. */
async function takeOf(req, fail) {
  const hf = String(req.hfJobId ?? '')
  const take = String(req.take ?? '')
  if (!HF_RX.test(hf) || !TAKE_RX.test(take)) fail('bad take id')
  const dir = path.join(P.staging, hf)
  const made = JSON.parse((await fs.readFile(path.join(dir, 'job.json'), 'utf8').catch(() => 'null')).replace(/^\uFEFF/, ''))
  const name = (await fs.readdir(dir).catch(() => [])).find((n) => n.startsWith(`${take}.`))
  const found = req.file ? await filedTake(req, made) : made && name ? { file: path.join(dir, name), sidecar: made } : null
  if (!found) fail(req.file ? 'that video is not where it was filed any more; reload the page and press Upscale again' : 'that take is no longer waiting on Review')
  const { file, sidecar } = found
  if (!VIDEO_RX.test(file)) fail('only a video can be upscaled')
  if (draftToFinish(sidecar, await readJsonl(P.queue))) fail(`this is a draft, so it is finished, not upscaled: ${req.file ? 'make its final from its card on Decided' : 'accept it on Review and choose 1080p or 4K'}`)
  if (await notDownloaded(file)) fail(`${path.basename(file)} has not been downloaded on this computer: run git lfs pull`)
  const info = await mp4Info(file)
  if (alreadyLarge(info, sidecar.params?.resolution)) fail('this video is already 4k')
  return { file, sidecar, info }
}

export function upscaleHandlers({ fail, emit, getCfg }) {
  const providerFor = (req) => providerOf(req) ?? fail(`unknown provider '${req.provider}'`)
  return {
    async 'upscale.price'(req) {
      const provider = providerFor(req)
      const { file, info } = await takeOf(req, fail)
      const { error } = sentFor(provider, getCfg(), file, info, toolOf(req))
      if (error) fail(error)
      await emit({ batchId: null, reqId: req.id, event: 'upscale.received' })
    },

    async 'upscale.approve'(req, { dry }) {
      const ask = (await readJsonl(P.jobRequests)).find((r) => r.type === 'upscale.price' && r.id === req.priceId)
      if (!ask) fail('that upscale was never priced')
      const priced = (await readJsonl(P.jobRequestResults)).find((e) => e.event === 'upscale.priced' && e.reqId === ask.id)
      // It runs where it was priced, whatever the switch says by now; the figure approved must be in that money.
      const provider = providerFor(ask)
      const price = amountOf({ provider, usd: priced?.usd, credits: priced?.credits })
      if (!price || price.unit !== unitOf(provider)) fail('that upscale has no price, so it cannot run')
      const given = amountOf({ usd: req.expectedTotalUsd, credits: req.expectedTotal })
      if (!sameAmount(price, given)) fail(`the price is ${formatAmount(price)}, not ${given ? formatAmount(given) : 'the one shown'}; press Upscale again`)
      const queue = await readJsonl(P.queue)
      const before = queue.find((q) => q.upscale?.priceId === ask.id)
      if (before?.upscale.requestId === req.id) return // an approve retried after a crash
      if (before) fail(`this upscale is already queued as ${before.jobId}`)
      const { file, sidecar, info } = await takeOf(ask, fail)
      if (dry) { await log(`DRY-RUN would upscale ${ask.hfJobId}/${ask.take} (${formatAmount(price)})`); return }

      // Its own copy: the take may be accepted or denied, and so moved, while this waits its turn.
      const copy = path.join(P.uploads, req.id, `source${path.extname(file).toLowerCase()}`)
      await fs.mkdir(path.dirname(copy), { recursive: true })
      await fs.copyFile(file, copy)
      const tool = toolOf(ask)
      const s = provider === 'api' ? { model: BYTEPLUS_MODEL, resolution: '4k' } : upscaleSettings(getCfg(), tool)
      const { model } = s
      // Topaz's word for 4k is 2160p; people see one word.
      const resolution = s.resolution === '2160p' ? '4k' : s.resolution
      const jobId = newJobId()
      const prompt = sidecar.basePrompt ?? sidecar.prompt ?? ''
      await appendJsonl(P.queue, {
        jobId, provider, parentJobId: sidecar.jobId, attempt: sidecar.attempt ?? 1, stage: 'final',
        target: await currentShotId(sidecar.target), variant: sidecar.variant, model,
        // What the picture was made from, kept for people to read. The upscaler is sent the video alone.
        prompt, basePrompt: prompt,
        params: { resolution, ...(sidecar.params?.aspect_ratio && { aspect_ratio: sidecar.params.aspect_ratio }), ...(sidecar.params?.duration && { duration: sidecar.params.duration }) },
        refs: [], revisionNotes: [], label: sidecar.label ?? null,
        upscale: {
          requestId: req.id, priceId: ask.id, hfJobId: ask.hfJobId, take: ask.take, file: rel(copy),
          tool, ...(priced.estimated && { estimate: price.value }),
          from: sidecar.params?.resolution ?? null, ...(info && { hasAudio: info.hasAudio }),
        },
        priority: true,
        enqueuedAt: new Date().toISOString(), enqueuedBy: 'panel:upscale',
      })
      await emit({ batchId: null, reqId: req.id, event: 'queued', jobIds: { [sidecar.jobId]: jobId }, assigned: [], ...(price.unit === 'usd' ? { total: null, totalUsd: price.value } : { total: price.value }) })
      await log(`UPSCALE ${sidecar.jobId} -> ${jobId} to ${resolution} with ${model}${provider === 'api' ? ' at BytePlus' : ''} (${formatAmount(price)})`)
    },
  }
}

const inFlight = new Set()
const told = new Map()

/** Price what was asked and not priced yet. No lock held: the CLI uploads the video to price it. BytePlus's price is worked out from its list. */
export async function priceUpscales(state, { emit, cfg }) {
  const processed = new Set(state.processedRequests ?? [])
  const all = await readJsonl(P.jobRequests)
  const owner = requestOwners(all)
  const reqs = all.filter((r) => r.type === 'upscale.price' && processed.has(r.id) && owner(r) === 'mine')
  if (reqs.length === 0) return 0
  const events = await readJsonl(P.jobRequestResults)
  const settled = new Set(events.filter((e) => ['upscale.priced', 'upscale.error', 'rejected'].includes(e.event)).map((e) => e.reqId))
  const down = new Set()
  let n = 0
  for (const req of reqs) {
    if (settled.has(req.id) || inFlight.has(req.id)) continue
    const name = providerOf(req)
    if (!name || down.has(name)) continue
    inFlight.add(req.id)
    const service = providerForJob({ provider: name, upscale: {} })
    const error = (reason) => emit({ batchId: null, reqId: req.id, event: 'upscale.error', reason })
    try {
      const ready = await service.ready()
      if (!ready.ok) {
        // Not upscale.error: that settles it, and it is priced once the service works.
        if (told.get(req.id) !== ready.reason) await emit({ batchId: null, reqId: req.id, event: 'error', reason: `${ready.reason}; it is priced once that is fixed` })
        told.set(req.id, ready.reason)
        down.add(name)
        continue
      }
      told.delete(req.id)
      const { file, info } = await takeOf(req, (m) => { throw new Error(m) })
      const sent = sentFor(name, cfg, file, info, toolOf(req))
      if (sent.error) { await error(sent.error); continue }
      const listed = publishedPrice(toolOf(req), info)
      const { amount, error: why } = listed ?? await service.estimate(sent.model, sent.params, { entry: sent.entry })
      if (amount == null) { await error(why); continue }
      await emit({ batchId: null, reqId: req.id, event: 'upscale.priced', [amount.unit]: amount.value, ...(listed && { estimated: true }) })
      await log(`COST upscale ${req.hfJobId}/${req.take} ${sent.model} = ${listed ? 'about ' : ''}${formatAmount(amount)}`)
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
  const file = path.join(ROOT, job.upscale.file)
  if (!(await fs.access(file).then(() => true, () => false))) return { skip: `the video to upscale is not on this computer (${job.upscale.file})` }
  const own = { ...cfg, upscale: { ...cfg?.upscale ?? upscaleDefaults(), model: job.model, resolution: job.params.resolution } }
  const tool = toolOf(job.upscale)
  const sent = sentFor(providerOf(job), own, file, await mp4Info(file), tool)
  if (sent.error) return { skip: sent.error }
  // The estimate that was approved is its price: Higgsfield gives none to check it against.
  return { ...sent, ...(job.upscale.estimate != null && { estimate: { unit: 'credits', value: job.upscale.estimate } }), ...(TOPAZ[tool] && { waitTimeout: TOPAZ_WAIT }) }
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
