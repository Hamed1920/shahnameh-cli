import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

/**
 * The API's own catalogue beside the CLI's: what a job maps to on it, that it is
 * never fetched or written by the worker, and that nothing about a CLI job changed.
 * The fake CLI is set before models.mjs is imported, so no test can reach the real one.
 */

const HERE = path.dirname(fileURLToPath(import.meta.url))
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'fmfd-catalog-'))
const FAKE = path.join(TMP, 'fake-cli.cjs')
const SANDBOX = path.join(TMP, 'catalog.json')
const API_FILE = path.join(HERE, 'API_CATALOG.json')
fs.writeFileSync(FAKE, "process.stdout.write('[]')\n")
process.env.SHM_HIGGSFIELD_JS = FAKE
process.env.SHM_MODEL_CATALOG = SANDBOX

const { catalogAge, catalogPath, ensureFreshCatalog, loadCatalog, refreshCatalog } = await import('./lib/models.mjs')
const { finishesDraft, mapParams, modelEntry, modelProblem, summarizeModel } = await import('./lib/model-schema.mjs')

after(() => fs.rmSync(TMP, { recursive: true, force: true }))

const api = loadCatalog('api')
const e = (m) => api.models[m]
const cfg = { videoDraftResolution: '480p', videoFinalResolution: '1080p', videoDuration: 15, videoSound: true }
const refs = (n) => Array.from({ length: n }, (_, i) => `r${i + 1}.png`)
const job = { aspect_ratio: '16:9', duration: 15 }

test('the API catalogue holds the four models with the limits of their published schemas', () => {
  assert.equal(api.provider, 'api')
  assert.ok(Number.isFinite(Date.parse(api.fetchedAt)))
  assert.deepEqual(Object.keys(api.models), ['grok_image_2_0', 'muse_image_2_0', 'seedance_2_0', 'seedance_2_5'])
  for (const m of Object.values(api.models)) {
    assert.equal(m.usable, true)
    assert.ok(m.api.sources.length && m.api.sources.every((u) => /^https:\/\/(docs\.higgsfield\.ai\/docs|open\.higgsfield\.ai)\/models\//.test(u)))
    for (const kind of ['text', 'refs']) assert.match(m.api.endpoints[kind].path, /^\//)
    // The API's names live in api.fields only.
    assert.ok(!m.params.some((p) => p.name.endsWith('_urls')))
    assert.equal(m.api.fields.image_references, 'image_urls')
  }
  assert.deepEqual(Object.values(api.models).map((m) => m.refs.max), [10, 10, 9, 30])
  assert.deepEqual(e('seedance_2_5').stages, { draft: '480p', final: '4k', options: ['480p', '720p', '1080p', '4k'] })
  const dur = (m) => e(m).params.find((p) => p.name === 'duration')
  assert.deepEqual([dur('seedance_2_5').min, dur('seedance_2_5').max, dur('seedance_2_0').max], [4, 30, 15])
})

test('a 15 s Seedance draft and final with 11 references', () => {
  for (const [stage, resolution] of [['draft', '480p'], ['final', '1080p']]) {
    const out = mapParams(e('seedance_2_5'), { refs: refs(11), params: job, stage, cfg })
    assert.deepEqual(out.errors, [])
    assert.deepEqual(out.warnings, [])
    assert.deepEqual(out.params, { aspect_ratio: '16:9', duration: 15, resolution, generate_audio: true, image_references: refs(11) })
  }
})

test('text only, with sound off', () => {
  const on = mapParams(e('seedance_2_5'), { params: job, stage: 'draft', cfg })
  assert.deepEqual(on.params, { aspect_ratio: '16:9', duration: 15, resolution: '480p', generate_audio: true })
  const off = mapParams(e('seedance_2_5'), { params: { ...job, generate_audio: false }, stage: 'draft', cfg })
  assert.equal(off.params.generate_audio, false)
  assert.deepEqual([...off.warnings, ...off.errors], [])
})

test('Seedance 2.5 takes 4k when asked for it, and its usual final stays 1080p', () => {
  const asked = mapParams(e('seedance_2_5'), { params: { ...job, resolution: '4k' }, stage: 'final', cfg })
  assert.equal(asked.params.resolution, '4k')
  assert.deepEqual([...asked.warnings, ...asked.errors], [])
  assert.equal(mapParams(e('seedance_2_5'), { params: job, stage: 'final', cfg }).params.resolution, '1080p')
})

test('a resolution above what the API has is warned and gets the highest it has, not its default', () => {
  const entry = structuredClone(e('seedance_2_5'))
  entry.params.find((p) => p.name === 'resolution').enum = ['480p', '720p', '1080p']
  const out = mapParams(entry, { params: { ...job, resolution: '4k' }, cfg })
  assert.equal(out.params.resolution, '1080p')
  assert.match(out.warnings.join('\n'), /takes resolution 480p \/ 720p \/ 1080p, not 4k; using 1080p/)
  assert.deepEqual(out.errors, [])
  // Nothing at or below what was asked: the default. Not a resolution at all: the default.
  assert.equal(mapParams(e('grok_image_2_0'), { params: { resolution: '480p' } }).params.resolution, '1k')
  assert.equal(mapParams(e('seedance_2_5'), { params: { aspect_ratio: 'auto' }, cfg }).params.aspect_ratio, '16:9')
})

test('too many references, and recordings past the API limits', () => {
  assert.match(mapParams(e('seedance_2_5'), { refs: refs(31), cfg }).errors.join(), /at most 30 reference images; 31 attached/)
  assert.match(mapParams(e('seedance_2_0'), { refs: refs(11), cfg }).errors.join(), /at most 9 reference images/)
  assert.match(mapParams(e('grok_image_2_0'), { refs: refs(11) }).errors.join(), /at most 10 reference images/)
  assert.match(mapParams(e('seedance_2_0'), { refs: refs(1), audio: ['a.wav', 'b.wav', 'c.wav', 'd.wav'], cfg }).errors.join(), /at most 3 recordings/)
  assert.match(mapParams(e('seedance_2_0'), { audio: ['a.wav'], cfg }).errors.join(), /only beside a reference image/)
  assert.deepEqual(mapParams(e('seedance_2_5'), { audio: ['a.wav'], cfg }).errors, [])
})

test('a draft made through the CLI is never finished as one on the API', () => {
  const sidecar = { model: 'seedance_2_5', prompt: 'p', refs: [], sentRefs: [], hfDraft: true, hfJobId: 'j1', params: {} }
  for (const m of Object.keys(api.models)) {
    assert.equal(finishesDraft({ decision: {}, sidecar, entry: e(m), cfg }).convert, false)
  }
  const out = mapParams(e('seedance_2_5'), { params: { draft: true, draft_job_id: 'j1' }, cfg })
  assert.equal(out.params.draft, undefined)
  assert.equal(out.params.draft_job_id, undefined)
})

test('an API draft is finished on the API only, as a real draft and before it expires', () => {
  const now = Date.parse('2026-12-28T12:00:00Z')
  const sidecar = { provider: 'api', model: 'seedance_2_5', prompt: 'p', refs: [], sentRefs: [], hfDraft: true, hfJobId: 'j1', params: {}, draftExpiresAt: '2027-01-04T12:00:00Z' }
  const go = (over = {}, entry = e('seedance_2_5')) => finishesDraft({ decision: {}, sidecar: { ...sidecar, ...over }, entry, cfg, now }).convert
  assert.equal(go(), true)
  assert.equal(go({ hfDraft: undefined }), false, 'an ordinary 480p made before drafts were wired up')
  assert.equal(go({ draftExpiresAt: '2026-12-28T11:00:00Z' }), false, 'expired')
  assert.equal(go({}, { params: [{ name: 'draft' }, { name: 'draft_job_id' }] }), false, 'the CLI cannot finish it')
  assert.equal(go({}, e('seedance_2_0')), false, 'a model without drafts')
})

test('a model the API does not have says to switch to CLI', () => {
  assert.equal(modelProblem(api, 'nano_banana_pro'), 'nano_banana_pro is not available through the Higgsfield API; switch to CLI for this model')
  assert.equal(modelProblem(api, 'seedance_2_5'), null)
  assert.equal(modelEntry(api, 'nano_banana_pro'), null)
  assert.equal(modelProblem({ models: {} }, 'nano_banana_pro'), 'nano_banana_pro is not a Higgsfield model (refresh the model list if it is new)')
})

test('CLI jobs map exactly as before', () => {
  const fixture = JSON.parse(fs.readFileSync(path.join(HERE, '..', 'scripts', 'stub-models.json'), 'utf8')).models
  const cli = (m) => summarizeModel(fixture[m])
  const base = { aspect_ratio: '16:9', duration: 15, generate_audio: true }

  assert.deepEqual(mapParams(cli('seedance_2_5'), { refs: refs(11), params: job, stage: 'final', cfg }), {
    params: { ...base, resolution: '1080p', image_references: refs(11), mode: 'omni_reference' }, warnings: [], errors: [],
  })
  assert.deepEqual(mapParams(cli('seedance_2_5'), { params: job, stage: 'draft', cfg }).params, { ...base, resolution: '480p', mode: 't2v' })
  // The CLI's fallback for a value it does not have is still the model's default.
  const high = mapParams(cli('seedance_2_5'), { params: { resolution: '4k' }, cfg })
  assert.equal(high.params.resolution, '720p')
  assert.deepEqual(high.warnings, ['seedance_2_5 takes resolution 480p / 720p / 1080p, not 4k; using 720p'])
  assert.deepEqual(mapParams(cli('nano_banana_pro'), { refs: refs(2), params: { aspect_ratio: '1:1' }, cfg }), {
    params: { aspect_ratio: '1:1', image_references: refs(2) }, warnings: [], errors: [],
  })
  assert.deepEqual(mapParams(cli('kling3_0'), { refs: refs(1), params: { duration: 10 }, cfg }), {
    params: { duration: 10, sound: 'on', start_image: 'r1.png' }, warnings: [], errors: [],
  })
})

test('each provider has its own file and cache, and nothing fetched ever touches the API one', async () => {
  assert.equal(catalogPath(), SANDBOX)
  assert.equal(catalogPath('cli'), SANDBOX)
  assert.equal(catalogPath('api'), API_FILE)
  assert.throws(() => catalogPath('other'), /unknown provider/)

  const before = fs.readFileSync(API_FILE, 'utf8')
  assert.equal(loadCatalog(), null)
  assert.equal(catalogAge(), Infinity)
  assert.ok(catalogAge('api') < Infinity)

  assert.equal((await refreshCatalog({ lockDir: TMP })).ok, true)
  assert.deepEqual(loadCatalog().models, {})
  assert.equal(loadCatalog().provider, undefined)
  assert.equal(loadCatalog('api').provider, 'api')
  assert.equal((await ensureFreshCatalog({ lockDir: TMP, provider: 'api' })).ok, true)

  // Even aimed at it by the override, a refresh refuses.
  process.env.SHM_MODEL_CATALOG = API_FILE
  try {
    assert.match((await refreshCatalog({ lockDir: TMP })).error, /API catalogue is not fetched/)
  } finally {
    process.env.SHM_MODEL_CATALOG = SANDBOX
  }
  assert.equal(fs.readFileSync(API_FILE, 'utf8'), before)
})

test('an API param the endpoint in use does not take is warned and dropped', () => {
  const params = { ...job, output_format: 'mov' }
  const text = mapParams(e('seedance_2_5'), { params, cfg })
  assert.equal(text.params.output_format, 'mov')
  assert.deepEqual(text.warnings, [])
  const withRefs = mapParams(e('seedance_2_5'), { refs: refs(1), params, cfg })
  assert.equal(withRefs.params.output_format, undefined)
  assert.deepEqual(withRefs.warnings, ['seedance_2_5 takes no output_format with reference files through the API; dropped'])
  assert.deepEqual(withRefs.params.image_references, refs(1))
  assert.equal(withRefs.params.duration, 15)
})
