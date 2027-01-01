#!/usr/bin/env node
/**
 * Build worker/API_CATALOG.json from Higgsfield's public API docs.
 *
 *   node scripts/build-api-catalog.mjs
 *
 * The API has no "list models" endpoint, so the catalogue is committed rather
 * than fetched by the worker. Each workflow page carries a "Complete JSON
 * schema" block; that block is the source for every param, enum, default and
 * limit here, so nothing is typed in by hand. No key is needed or read.
 *
 * Entries have the same shape as MODEL_CATALOG.json (summarizeModel), under the
 * CLI's param names, so mapParams and the pickers work on either. The API's own
 * names appear only in `entry.api.fields`. Every other name in `entry.api`
 * (an endpoint's `params`, `limits`) is a catalogue name.
 *
 * Nothing is written unless every page was read and parsed.
 */
import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { summarizeModel } from '../worker/lib/model-schema.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const OUT = path.resolve(HERE, '..', 'worker', 'API_CATALOG.json')
const CLI_CATALOG = path.resolve(HERE, '..', 'worker', 'MODEL_CATALOG.json')
const DOCS = 'https://docs.higgsfield.ai/docs'

// Which page describes which workflow. The ids are the CLI's, so a job's model means the same on both.
// Grok has one endpoint for both: it edits when images are attached.
const MODELS = [
  { id: 'seedance_2_5', name: 'Seedance 2.5', type: 'video', text: 'seedance-2-5/text-to-video', refs: 'seedance-2-5/reference-to-video', finalize: 'bytedance/seedance-2.5/finalize-draft', resolutionsFrom: 'bytedance/seedance-2.5' },
  { id: 'seedance_2_0', name: 'Seedance 2.0', type: 'video', text: 'seedance-2/text-to-video', refs: 'seedance-2/reference-to-video' },
  { id: 'grok_image_2_0', name: 'Grok Image 2.0', type: 'image', text: 'grok-image-2/generate-and-edit', refs: 'grok-image-2/generate-and-edit' },
  { id: 'muse_image_2_0', name: 'Muse Image 2.0', type: 'image', text: 'muse-image-2-0/text-to-image', refs: 'muse-image-2-0/edit' },
]

/** API field name -> catalogue param name. Anything not listed is called the same on both. */
const RENAMED = { image_urls: 'image_references', audio_urls: 'audio_references', video_urls: 'video_references' }
const REFERENCE_PARAMS = new Set(Object.values(RENAMED))

/** The endpoint path and input schema a workflow page states. Throws when either is missing. */
function parsePage(md, url) {
  const endpoint = md.match(/\*\*Endpoint:\*\*\s*`POST https:\/\/api\.higgsfield\.ai(\/[^`\s]+)`/)
  if (!endpoint) throw new Error(`no endpoint on ${url}`)
  const at = md.indexOf('Complete JSON schema')
  if (at < 0) throw new Error(`no "Complete JSON schema" block on ${url}`)
  // The block is inside a blockquote: drop the "> " before reading the fence.
  const body = md.slice(at).split(/\r?\n/).map((l) => l.replace(/^> ?/, '')).join('\n')
  const fence = body.match(/```json[^\n]*\n([\s\S]*?)\n```/)
  if (!fence) throw new Error(`no JSON in the schema block on ${url}`)
  const schema = JSON.parse(fence[1])
  if (!schema.properties) throw new Error(`the schema on ${url} has no properties`)
  return { path: endpoint[1], schema }
}

async function fetchPage(slug) {
  const url = `${DOCS}/models/${slug}.md`
  const res = await fetch(url, { signal: AbortSignal.timeout(30_000) })
  if (!res.ok) throw new Error(`${url} answered ${res.status}`)
  return { url, ...parsePage(await res.text(), url) }
}

/**
 * The draft workflow of a model. docs.higgsfield.ai does not describe Seedance's (seen 2026-12-28); the
 * model's own page on open.higgsfield.ai does, as prose rather than a schema. So the page only confirms
 * what is relied on here, and the build stops if it no longer says it.
 */
async function fetchFinalize(id, endpoints) {
  const { url, text } = await fetchOpenPage(id)
  const drafts = text.slice(text.lastIndexOf('Supported draft endpoints'))
  for (const [what, ok] of [
    ['the finalize endpoint', text.includes(`https://api.higgsfield.ai/${id}`)],
    ['draft_id', /\bdraft_id string/.test(text)],
    ['draft: true', text.includes('draft: true')],
    ['1080p and 4k', /supports 1080p and 4k/i.test(text)],
    ...endpoints.map((p) => [`drafts on ${p}`, drafts.includes(p.replace(/^\//, ''))]),
  ]) if (!ok) throw new Error(`${url} no longer states ${what}`)
  return { url, path: `/${id}`, idField: 'draft_id' }
}

/** A page of open.higgsfield.ai as plain text. */
async function fetchOpenPage(id) {
  const url = `https://open.higgsfield.ai/models/${id}/api-reference`
  const res = await fetch(url, { signal: AbortSignal.timeout(30_000) })
  if (!res.ok) throw new Error(`${url} answered ${res.status}`)
  return { url, text: (await res.text()).replace(/<script[\s\S]*?<\/script>/g, ' ').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ') }
}

/**
 * The resolutions of a model whose schema on docs.higgsfield.ai is behind its own page: Seedance 2.5 got
 * 4k there first (seen 2027-01-01). Only ever adds to the schema's list, and the build stops if the page
 * no longer states a list that holds all of it.
 */
async function widenResolutions(page, base) {
  const { url, text } = await fetchOpenPage(`${base}/${page.path.split('/').at(-1)}`)
  const stated = text.match(/\bresolution string .{0,40}?Options: ([0-9a-z, ]+)\./)?.[1].split(',').map((v) => v.trim())
  const listed = page.schema.properties.resolution?.enum ?? []
  if (!stated || !listed.every((v) => stated.includes(v))) throw new Error(`${url} no longer states the resolutions`)
  page.schema.properties.resolution.enum = stated
  return url
}

/** Names any branch of an if/else chain requires: what can satisfy "attach at least one of these". */
function branchRequired(node) {
  if (!node) return []
  return [...(node.required ?? []), ...(node.if?.required ?? []), ...branchRequired(node.else)]
}

const narrowest = (values, pick) => (values.length ? pick(...values) : undefined)

/** One catalogue param out of the same property on both endpoints: only what both accept. */
function mergeParam(name, props, required) {
  const enums = props.filter((p) => p.enum).map((p) => p.enum)
  const min = narrowest(props.map((p) => p.minimum).filter(Number.isFinite), Math.max)
  const max = narrowest(props.map((p) => p.maximum).filter(Number.isFinite), Math.min)
  return {
    name,
    type: props[0].type,
    default: props[0].default ?? null,
    required,
    ...(enums.length && { enum: enums[0].filter((v) => enums.every((e) => e.includes(v))) }),
    ...(min !== undefined && { min }),
    ...(max !== undefined && { max }),
  }
}

function buildEntry(model, text, refs, cliName, finalize = null, openPages = []) {
  const textProps = text.schema.properties
  const refProps = refs.schema.properties
  const apiNames = [...new Set([...Object.keys(textProps), ...Object.keys(refProps)])]
  const catalogName = (n) => RENAMED[n] ?? n
  // Required means required of a plain prompt job; an edit endpoint's required image is what picks it.
  const required = new Set(text.schema.required ?? [])
  const params = apiNames
    .map((n) => mergeParam(catalogName(n), [textProps[n], refProps[n]].filter(Boolean), required.has(n)))
    // Under the CLI's names, so hasHiggsfieldDrafts reads both catalogues alike.
    .concat(finalize ? [
      { name: 'draft', type: 'boolean', default: false, required: false },
      { name: 'draft_job_id', type: 'string', default: null, required: false },
    ] : [])
    .sort((a, b) => a.name.localeCompare(b.name))

  // The limits as rules, in the CLI catalogue's own form, so summarizeModel reads them the same way.
  const rules = []
  const limits = {}
  for (const [apiName, name] of Object.entries(RENAMED)) {
    const max = refProps[apiName]?.maxItems
    if (!Number.isFinite(max)) continue
    limits[name] = max
    rules.push({ cel: `size(params.${name}) <= ${max}`, message: `at most ${max} ${name} are allowed` })
  }

  const entry = summarizeModel({
    job_type: model.id,
    display_name: cliName ?? model.name,
    type: model.type,
    params,
    rules,
  })

  const textNames = Object.keys(textProps).map(catalogName)
  // A page shared by both (Grok) lists the image array; a job with no reference never sends it.
  const endpoints = {
    text: { path: text.path, params: textNames.filter((n) => !REFERENCE_PARAMS.has(n)).sort() },
    refs: { path: refs.path, params: Object.keys(refProps).map(catalogName).sort() },
  }
  if (finalize) for (const e of Object.values(endpoints)) e.params = [...new Set([...e.params, 'draft'])].sort()
  const either = branchRequired(refs.schema.if ? refs.schema : null)
  return {
    ...entry,
    api: {
      endpoints,
      ...(finalize && { finalize: { path: finalize.path, idField: finalize.idField } }),
      fields: Object.fromEntries(Object.entries(RENAMED).filter(([apiName]) => apiName in refProps).map(([apiName, name]) => [name, apiName])),
      // How a prompt points at the nth image. The docs do not say for Seedance; to be confirmed by a live run.
      imageToken: '@Image{n}',
      limits,
      // Some reference endpoints take audio only beside a picture or a video.
      ...(either.length && 'audio_urls' in refProps && !either.includes('audio_urls') && { audioNeedsVisual: true }),
      sources: [...new Set([text.url, refs.url, ...openPages, ...(finalize ? [finalize.url] : [])])],
    },
  }
}

async function main() {
  const cli = JSON.parse(await fs.readFile(CLI_CATALOG, 'utf8').catch(() => '{}'))
  const models = {}
  for (const m of [...MODELS].sort((a, b) => a.id.localeCompare(b.id))) {
    const [text, refs] = await Promise.all([fetchPage(m.text), fetchPage(m.refs)])
    const openPages = m.resolutionsFrom ? await Promise.all([text, refs].map((p) => widenResolutions(p, m.resolutionsFrom))) : []
    const finalize = m.finalize ? await fetchFinalize(m.finalize, [text.path, refs.path]) : null
    const entry = buildEntry(m, text, refs, cli.models?.[m.id]?.display_name, finalize, openPages)
    if (!entry.usable) throw new Error(`${m.id} came out unusable: ${entry.why}`)
    models[m.id] = entry
  }
  const tmp = `${OUT}.tmp`
  await fs.writeFile(tmp, JSON.stringify({
    _comment: 'Written by scripts/build-api-catalog.mjs from the public Higgsfield API docs. Do not edit by hand; run the script again. The worker never writes it.',
    provider: 'api',
    fetchedAt: new Date().toISOString(),
    index: `${DOCS}/llms.txt`,
    models,
  }, null, 1) + '\n')
  await fs.rename(tmp, OUT)
  for (const m of Object.values(models)) {
    const dur = m.params.find((p) => p.name === 'duration')
    const res = m.params.find((p) => p.name === 'resolution')
    console.log(`${m.job_type}: refs ${m.refs?.max ?? 0}${dur ? `, ${dur.min}-${dur.max} s` : ''}${res ? `, ${res.enum.join('/')}` : ''}`)
  }
}

main().catch((e) => {
  console.error(`API catalogue not written: ${e.message}`)
  process.exitCode = 1
})
