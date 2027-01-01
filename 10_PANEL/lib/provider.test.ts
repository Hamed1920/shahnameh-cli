import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'

/**
 * The panel's side of the CLI / API switch: what gets stamped, what a page left
 * open is told, which catalogue answers, and what the sidebar adds up. Runs on a
 * temp copy of the projects folder; nothing here calls Higgsfield.
 */

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shm-provider-'))
process.env.SHM_PROJECTS = dir
for (const k of ['SHM_HIGGSFIELD_JS', 'SHM_HIGGSFIELD_API_BASE', 'HF_API_KEY', 'HF_API_SECRET']) delete process.env[k]
after(() => fs.rmSync(dir, { recursive: true, force: true }))

const { appendJobRequest, panelProvider, proposalMoved, providerMismatch } = await import('./job-requests.ts')
const { refreshApiKey, setProvider } = await import('../worker/lib/provider-setting.mjs')
const models = await import('./models.ts')
const { freshCatalog } = await import('./catalog.ts')
const { apiSpend, getAccount } = await import('./account.ts')
const { apiBlockedReason } = await import('./worker-guard.ts')
const { getProject } = await import('./projects.ts')

const NOW = Date.now()
const ago = (h: number) => new Date(NOW - h * 3600_000).toISOString()

function project(slug: string, code: string, ledger: string) {
  const root = path.join(dir, slug)
  fs.mkdirSync(path.join(root, '00_PROJECT', 'sync'), { recursive: true })
  fs.writeFileSync(path.join(root, 'project.json'), JSON.stringify({ schema: 1, slug, code, name: slug }))
  fs.writeFileSync(path.join(root, '00_PROJECT', 'sync', 'JOB_LEDGER.csv'), ledger)
}
const HEADER = 'job_id,state,cost,ingested,machine,provider,cost_usd\n'
project('one', 'ONE', HEADER
  + `a,GENERATED,,${ago(1)},this,api,0.5\n`
  + `b,GENERATED,120,${ago(1)},this,cli,\n`
  + `c,GENERATED,,${ago(48)},this,api,9\n`)
project('two', 'TWO', HEADER
  + `d,TIMED_OUT,,${ago(2)},another-machine,api,0.25\n`
  + `e,FAILED,,${ago(2)},this,api,4\n`)

test('every request is stamped from the switch, whatever the record says', async () => {
  const pr = (await getProject('one'))!
  const lines = () => fs.readFileSync(pr.P.jobRequests, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
  const record = { id: 'jr_1', ts: ago(0), reviewer: 'x', type: 'batch.discard' as const, batchId: 'B' }

  assert.equal(panelProvider(), 'cli')
  await appendJobRequest(pr, { ...record, provider: 'api' } as typeof record)
  setProvider('api', dir)
  await appendJobRequest(pr, { ...record, id: 'jr_2' })
  setProvider('cli', dir)

  assert.deepEqual(lines().map((l) => l.provider), ['cli', 'api'])
  assert.ok(lines().every((l) => l.machine))
})

test('a page drawn for the other mode is told to reload; one that sends nothing is not', () => {
  setProvider('cli', dir)
  for (const nothing of [undefined, null, '']) assert.equal(providerMismatch(nothing), null)
  assert.equal(providerMismatch('cli'), null)
  assert.match(providerMismatch('api')!, /through the CLI.*Reload/)
  // Waiting in the approvals inbox: runs only through what it was asked for with, and no stamp is the CLI.
  assert.equal(proposalMoved(undefined, 'cli'), null)
  assert.equal(proposalMoved('api', 'api'), null)
  assert.match(proposalMoved('cli', 'api')!, /asked for through the CLI.*now generates through the API/)
  assert.match(proposalMoved(undefined, 'api')!, /asked for through the CLI/)
  assert.ok(providerMismatch('nonsense'))
  setProvider('api', dir)
  assert.match(providerMismatch('cli')!, /through the API.*Reload/)
  setProvider('cli', dir)
})

test('pickers and problems follow the switch', () => {
  setProvider('api', dir)
  freshCatalog()
  assert.equal(models.activeProvider(), 'api')
  const ids = models.modelsFor(null).map((m) => m.job_type)
  assert.ok(ids.includes('seedance_2_5'))
  assert.ok(!ids.includes('nano_banana_pro'))
  assert.equal(models.modelProblemOf('nano_banana_pro'),
    'nano_banana_pro is not available through the Higgsfield API; switch to CLI for this model')

  setProvider('cli', dir)
  freshCatalog()
  assert.equal(models.modelProblemOf('nano_banana_pro'), null)
  assert.ok(models.modelsFor('image').some((m) => m.job_type === 'nano_banana_pro'))
})

test('kind and name come from the other catalogue when this one lacks the model', () => {
  // Only the API has it.
  assert.equal(models.modelKindOf('grok_image_2_0', 'cli'), 'image')
  assert.notEqual(models.modelLabel('muse_image_2_0', 'cli'), 'muse_image_2_0')
  // Only the CLI has it.
  assert.equal(models.modelKindOf('nano_banana_pro', 'api'), 'image')
  assert.equal(models.isVideoModel('nano_banana_pro', 'api'), false)
  assert.equal(models.modelLabel('nano_banana_pro', 'api'), models.modelLabel('nano_banana_pro', 'cli'))
  assert.notEqual(models.modelLabel('nano_banana_pro', 'api'), 'nano_banana_pro')
  assert.equal(models.modelLabel('no_such_model', 'api'), 'no_such_model')
})

test('API spend: dollars of the last day, every project and machine, and whether limits are set', async () => {
  const s = await apiSpend(NOW)
  assert.equal(s.spentUsd, 0.75)
  assert.equal(s.hours, 24)
  assert.equal(s.limits.set, s.limits.perJobUsd !== null && s.limits.windowUsd !== null)
})

test('a sandbox never asks the real API', async () => {
  assert.equal(apiBlockedReason({}), null)
  assert.ok(apiBlockedReason({ SHM_PROJECTS: dir }))
  assert.ok(apiBlockedReason({ SHM_HIGGSFIELD_JS: 'stub.js' }))
  assert.equal(apiBlockedReason({ SHM_PROJECTS: dir, SHM_HIGGSFIELD_API_BASE: 'http://127.0.0.1:1' }), null)

  const realFetch = globalThis.fetch
  globalThis.fetch = () => { throw new Error('the panel called out') }
  try {
    const a = await getAccount('api')
    assert.equal(a.ok, false)
    assert.equal(a.provider, 'api')
    assert.match(a.ok ? '' : a.reason, /sandbox/)
  } finally {
    globalThis.fetch = realFetch
  }
})

test('a running worker reads a key added or replaced in .env.local, never in a sandbox', () => {
  const file = path.join(dir, 'env-test')
  const env: Record<string, string | undefined> = {}
  refreshApiKey(file, env as unknown as NodeJS.ProcessEnv)
  assert.deepEqual(env, {})
  fs.writeFileSync(file, 'HF_API_KEY=one\nHF_API_SECRET=two\nSHM_AUTH=on\n')
  refreshApiKey(file, env as unknown as NodeJS.ProcessEnv)
  assert.deepEqual(env, { HF_API_KEY: 'one', HF_API_SECRET: 'two' })
  fs.writeFileSync(file, 'HF_API_KEY=three\nHF_API_SECRET=four\n')
  refreshApiKey(file, env as unknown as NodeJS.ProcessEnv)
  assert.equal(env.HF_API_KEY, 'three')
  // BytePlus's key is read by itself, whether or not Higgsfield's two are there.
  fs.writeFileSync(file, 'BYTEPLUS_MEDIAKIT_API_KEY=five\n')
  refreshApiKey(file, env as unknown as NodeJS.ProcessEnv)
  assert.deepEqual([(env as Record<string, string | undefined>).BYTEPLUS_MEDIAKIT_API_KEY, env.HF_API_KEY], ['five', 'three'])
  const sandbox = { SHM_HIGGSFIELD_JS: 'stub' }
  refreshApiKey(file, sandbox as unknown as NodeJS.ProcessEnv)
  assert.deepEqual(sandbox, { SHM_HIGGSFIELD_JS: 'stub' })
})
