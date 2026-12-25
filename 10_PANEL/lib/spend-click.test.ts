import assert from 'node:assert/strict'
import fs from 'node:fs'
import { register } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'

/**
 * The clicks that spend, run as the panel runs them: a page left showing the other provider is
 * refused before anything is written, and an approval keeps its figure in its own unit. Only the
 * guard, the cache refresh and the inbox are stood in for; the temp folder stands for the projects.
 */

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shm-click-'))
process.env.SHM_PROJECTS = dir
for (const k of ['SHM_HIGGSFIELD_JS', 'SHM_HIGGSFIELD_API_BASE', 'HF_API_KEY', 'HF_API_SECRET']) delete process.env[k]
after(() => fs.rmSync(dir, { recursive: true, force: true }))

// Node knows neither the '@/' alias nor imports without an extension, which Next resolves.
const hooks = `
  const root = ${JSON.stringify(new URL('../', import.meta.url).href)}
  const stubs = {
    '@/lib/actor': "export const gate = async () => ({ ok: true, actor: {} }); export const gateMode = async () => ({ ok: true, mode: globalThis.gateModeIs ?? 'execute', actor: {} }); export const whoStamp = () => ({ reviewer: 't' })",
    '@/lib/revalidate': 'export const revalidateProject = () => {}',
    '@/lib/propose': 'export const proposeApproval = async (...a) => { (globalThis.proposed ??= []).push(a); return { ok: true, pending: true } }',
  }
  export async function resolve(spec, ctx, next) {
    if (stubs[spec]) return { url: 'data:text/javascript,' + encodeURIComponent(stubs[spec]), shortCircuit: true }
    const s = spec.startsWith('@/') ? new URL(spec.slice(2), root).href : spec
    try { return await next(s, ctx) } catch (e) {
      if (!/^(\\.|file:)/.test(s)) throw e
      return next(s + '.ts', ctx)
    }
  }
`
register('data:text/javascript,' + encodeURIComponent(hooks))

const root = path.join(dir, 'one')
fs.mkdirSync(path.join(root, '00_PROJECT', 'queue'), { recursive: true })
fs.writeFileSync(path.join(root, 'project.json'), JSON.stringify({ schema: 1, slug: 'one', code: 'ONE', name: 'one' }))
fs.writeFileSync(path.join(root, '00_PROJECT', 'queue', 'QUEUE.jsonl'), JSON.stringify({ jobId: 'J1', stage: 'draft' }) + '\n')

const { setProvider } = await import('../worker/lib/provider-setting.mjs')
const { getProject } = await import('./projects.ts')
const decided = await import('../app/[project]/decided/actions.ts')
const queue = await import('../app/[project]/queue/actions.ts')
const { executeApproval } = await import('./approval-exec.ts')
const { expectedTotals } = await import('./approval-summary.ts')

const pr = (await getProject('one'))!
const written = () => (fs.existsSync(pr.P.jobRequests)
  ? fs.readFileSync(pr.P.jobRequests, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : [])
const form = (o: Record<string, string>) => {
  const fd = new FormData()
  for (const [k, v] of Object.entries(o)) fd.set(k, v)
  return fd
}

test('1080p, Regenerate and Retry are refused from a page showing the other provider', async () => {
  setProvider('api', dir)
  const g = globalThis as { gateModeIs?: string; proposed?: unknown[] }
  for (const mode of ['execute', 'propose']) {
    g.gateModeIs = mode
    for (const r of [
      await decided.requestFinalize(form({ project: 'one', jobId: 'J1', shownProvider: 'cli' })),
      await decided.requestRegenerate(form({ project: 'one', jobId: 'J1', shownProvider: 'cli' })),
    ]) assert.match(r.error ?? '', /Reload/)
  }
  assert.match((await queue.actOnFailedJob('one', 'J1', 'retry', 'cli')).error ?? '', /Reload/)
  assert.equal(written().length, 0)
  assert.equal(g.proposed, undefined)

  g.gateModeIs = 'execute'
  assert.equal((await decided.requestFinalize(form({ project: 'one', jobId: 'J1', shownProvider: 'api' }))).ok, true)
  assert.equal(written().length, 1)
  setProvider('cli', dir)
})

test('an approval run from the inbox keeps its figure, in dollars or credits', async () => {
  fs.rmSync(pr.P.jobRequests, { force: true })
  const stored = (p: object) => JSON.parse(JSON.stringify(p))
  const usd = expectedTotals({ unit: 'usd', value: 4 })
  const credits = expectedTotals({ unit: 'credits', value: 45 })

  const studio = { op: 'approve', sessionId: 'ss_abcd', genId: 'g123' }
  assert.equal((await executeApproval('studio.spend', 'one', stored({ ...studio, ...usd }), {} as never)).ok, true)
  assert.equal((await executeApproval('studio.spend', 'one', stored({ ...studio, ...credits }), {} as never)).ok, true)

  fs.writeFileSync(pr.P.jobRequests, written().map((r) => JSON.stringify(r)).join('\n') + '\n'
    + JSON.stringify({ id: 'jr_s', ts: new Date().toISOString(), reviewer: 't', type: 'batch.submit', batchId: 'B1', name: 'B1', jobs: [], provider: 'api' }) + '\n')
  fs.writeFileSync(pr.P.jobRequestResults, JSON.stringify({ event: 'priced', ts: new Date().toISOString(), batchId: 'B1', reqId: 'jr_s', jobs: [], total: null, totalUsd: 4, unpriced: 0, provider: 'api' }) + '\n')
  const r = await executeApproval('batch.approve', 'one', stored({ batchId: 'B1', ...usd }), {} as never)
  assert.equal(r.ok, true, r.error)

  const figures = written().filter((x) => x.type !== 'batch.submit').map((x) => [x.type, x.expectedTotal, x.expectedTotalUsd])
  assert.deepEqual(figures, [['studio.approve', null, 4], ['studio.approve', 45, undefined], ['batch.approve', null, 4]])
})
