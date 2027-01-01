import bundledJson from '../worker/MODEL_CATALOG.json' with { type: 'json' }
import apiJson from '../worker/API_CATALOG.json' with { type: 'json' }
import {
  INTERNAL_PARAMS, clampDurationOf, durationOptionsOf, isVideo, mapParams, maxRefs, modelEntry, modelKind, modelProblem, usableModels,
} from '../worker/lib/model-schema.mjs'
import type { Provider } from './money'

/**
 * The Higgsfield model catalogue as the panel sees it: the file the worker
 * fetches from `model list` / `model get` (worker/lib/models.mjs), bundled at
 * build time so the browser can draw pickers and settings without a request.
 *
 * The worker rewrites the file (daily, or from the Refresh button) while a
 * production build keeps the copy it was built with. So the server reads the
 * file again (lib/catalog.ts), the project layout hands a newer copy to the
 * browser (components/catalog-sync.tsx), and installCatalog swaps it in here.
 *
 * The rules themselves live in worker/lib/model-schema.mjs, shared with the
 * worker, so what the page allows is what the worker will send.
 *
 * There are two catalogues, one for each way of generating: the CLI's and the
 * API's (worker/API_CATALOG.json, committed and much shorter). Pickers and
 * problems follow the one in use (installProvider). Only a job's kind and name
 * fall back to the other, since history holds jobs made either way.
 */

export interface ModelParam {
  name: string
  type: string
  default: string | number | boolean | null
  required: boolean
  enum?: (string | number)[]
}

export interface ModelInfo {
  job_type: string
  display_name: string
  type: 'image' | 'video' | string
  usable: boolean
  why?: string
  params: ModelParam[]
  rules: string[]
  refs: { param: 'image_references' | 'start_image'; max: number; min: number } | null
  sound: { param: string; kind: 'bool' | 'onoff' } | null
  stages: { draft: string; final: string; options: string[] } | null
}

export interface ModelCatalog {
  /** 'api' on the API's catalogue; absent on the CLI's. */
  provider?: Provider
  fetchedAt: string | null
  models: Record<string, ModelInfo>
}

const BUNDLED: Record<Provider, ModelCatalog> = {
  cli: bundledJson as unknown as ModelCatalog,
  api: apiJson as unknown as ModelCatalog,
}
const current: Record<Provider, ModelCatalog> = { ...BUNDLED }
let active: Provider = 'cli'

/** Whose catalogue the pickers and problems follow. Set from the machine's switch (lib/catalog.ts). */
export function installProvider(provider: Provider) {
  active = provider === 'api' ? 'api' : 'cli'
}
export const activeProvider = (): Provider => active

/** The catalogue in use: the bundled one until a newer one is installed. */
export const catalog = (provider: Provider = active): ModelCatalog => current[provider]

/** When the build's copy was fetched, so the server can tell whether a browser needs a newer one. */
export const bundledFetchedAt = (provider: Provider = 'cli') => BUNDLED[provider].fetchedAt

/** Use this catalogue from now on, in place of its provider's. A missing or torn one keeps the current. */
export function installCatalog(next: ModelCatalog | null | undefined) {
  if (!next?.models) return
  const provider = next.provider === 'api' ? 'api' : 'cli'
  if (next.fetchedAt !== current[provider].fetchedAt) current[provider] = next
}

export const modelInfo = (model: string | null | undefined, provider: Provider = active): ModelInfo | null =>
  modelEntry(current[provider], model) as ModelInfo | null

/** The catalogue that knows this model: the one asked for, else the other, else the one asked for. */
function knowing(model: string | null | undefined, provider: Provider): ModelCatalog {
  const other: Provider = provider === 'api' ? 'cli' : 'api'
  return current[modelInfo(model, provider) || !modelInfo(model, other) ? provider : other]
}

export const modelKindOf = (model: string | null | undefined, provider: Provider = active): 'image' | 'video' | null =>
  modelKind(knowing(model, provider), model) as 'image' | 'video' | null
export const isVideoModel = (model: string | null | undefined, provider: Provider = active): boolean =>
  isVideo(knowing(model, provider), model)
export const modelProblemOf = (model: string | null | undefined, provider: Provider = active): string | null =>
  modelProblem(current[provider], model)
export const refLimit = (model: string | null | undefined): number => maxRefs(modelInfo(model))

/** Usable models of one kind (or both), the config's pinned ones first. */
export const modelsFor = (kind: 'image' | 'video' | null, pinned: string[] = [], provider: Provider = active): ModelInfo[] =>
  usableModels(current[provider], kind, pinned) as ModelInfo[]

/** The display name from either catalogue, or the job type when neither knows it. */
export const modelLabel = (model: string | null | undefined, provider: Provider = active): string =>
  (modelEntry(knowing(model, provider), model) as ModelInfo | null)?.display_name ?? String(model ?? '')

/** Params a person sets, in the order the model lists them: not the prompt or the images. */
export function settableParams(model: string | null | undefined): ModelParam[] {
  const info = modelInfo(model)
  if (!info) return []
  return info.params.filter((p) => !INTERNAL_PARAMS.has(p.name) && p.name !== 'generate_audio' && p.name !== 'sound')
}

/** The aspect ratios this model takes, else the config's list. */
export function aspectRatiosFor(model: string | null | undefined, fallback: string[]): string[] {
  const p = modelInfo(model)?.params.find((x) => x.name === 'aspect_ratio')
  return p?.enum ? p.enum.map(String) : fallback
}

/** Durations: the model's list, else the config's; null when the model has no duration. */
export function durationsFor(model: string | null | undefined, fallback: number[]): number[] | null {
  const info = modelInfo(model)
  if (!info) return fallback
  const p = info.params.find((x) => x.name === 'duration')
  if (!p) return null
  return p.enum ? p.enum.map(Number) : fallback
}

export type DurationOptions =
  | { kind: 'enum'; values: number[] }
  | { kind: 'range'; min: number; max: number; presets: number[] }
  | { kind: 'list'; values: number[] }

/** How this model's length is chosen; null when it has no duration (rules in worker/lib/model-schema.mjs). */
export const durationOptions = (model: string | null | undefined, fallback: number[]): DurationOptions | null =>
  durationOptionsOf(modelInfo(model), fallback) as DurationOptions | null

/** A length this model takes: the value kept when it fits, else the nearest allowed one. */
export const clampDuration = (model: string | null | undefined, value: number | null | undefined, fallback: number[]): number | null =>
  clampDurationOf(modelInfo(model), value, fallback)

export const hasSound = (model: string | null | undefined): boolean => {
  const info = modelEntry(knowing(model, active), model) as ModelInfo | null
  return info ? Boolean(info.sound) : isVideoModel(model)
}

export const hasDraft = (model: string | null | undefined, provider: Provider = active): boolean => {
  const info = modelEntry(knowing(model, provider), model) as ModelInfo | null
  return info ? Boolean(info.stages) : isVideoModel(model, provider)
}

/**
 * The resolution a draft or final renders at for this model, as the worker
 * picks it (stageResolution in worker/lib/batch.mjs): the config's when the
 * model offers it, else the model's lowest or highest. Null when it has no steps.
 */
export function stageResolutionFor(model: string | null | undefined, stage: 'draft' | 'final', cfg: { videoDraftResolution: string; videoFinalResolution: string }): string | null {
  const info = modelInfo(model)
  const want = stage === 'final' ? cfg.videoFinalResolution : cfg.videoDraftResolution
  if (!info) return want
  if (!info.stages) return null
  return info.stages.options.includes(want) ? want : info.stages[stage]
}

/**
 * What a final of this model can render at: the usual resolution first, then any higher one it offers
 * (Seedance's 4k). One entry when there is nothing to choose, none when the model has no steps.
 */
export function finalResolutionsFor(model: string | null | undefined, cfg: { videoDraftResolution: string; videoFinalResolution: string }): string[] {
  const usual = stageResolutionFor(model, 'final', cfg)
  if (!usual) return []
  const options = modelInfo(model)?.stages?.options ?? []
  return [usual, ...options.slice(options.indexOf(usual) + 1).filter(() => options.includes(usual))]
}

/** Params already covered by their own controls (aspect, duration, draft/final). */
export function extraParams(model: string | null | undefined): ModelParam[] {
  const info = modelInfo(model)
  return settableParams(model).filter((p) =>
    p.name !== 'aspect_ratio' && p.name !== 'duration' && !(p.name === 'resolution' && info?.stages)
    // The worker sets Seedance's mode from whether references are attached; editing or
    // extending a video is not something a prompt row does.
    && !(p.name === 'mode' && p.enum?.some((v) => ['t2v', 'omni_reference', 'text-to-video', 'reference-to-video'].includes(String(v))))
    && p.name !== 'extension_mode'
    && !/array|object/.test(String(p.type ?? '')))
}

/** What the worker would do with these references and params: errors block, warnings inform. */
export function checkModelFit(model: string, refs: string[], params: Record<string, unknown>, stage: string | null) {
  return mapParams(modelInfo(model), { refs, params, stage }) as { params: Record<string, unknown>; warnings: string[]; errors: string[] }
}
