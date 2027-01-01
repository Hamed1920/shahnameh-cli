import { describe, test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { startStubApi } from '../scripts/stub-api.mjs'
import { parseLedger } from './lib/spend.mjs'

/**
 * worker.mjs with both providers: spawned with --once against a throwaway
 * project, the fake CLI and the fake API. Nothing here can spend: the CLI is
 * the stub and the API base is this computer.
 */
const HERE = path.dirname(fileURLToPath(import.meta.url))
const WORKER = path.join(HERE, 'worker.mjs')
const STUB_CLI = path.resolve(HERE, '..', 'scripts', 'stub-higgsfield.js')
const BASE = fs.mkdtempSync(path.join(os.tmpdir(), 'fmfd-pw-'))
const CATALOG = path.join(BASE, 'catalog.json')
const CONFIG = JSON.parse(fs.readFileSync(path.join(HERE, 'config.json'), 'utf8'))
const OLD_HEADER = 'job_id,content_hash,author,type,target,resolved_target,variant,engine,state,ingested,source_file,parent_job_id,hf_job_id,attempt,cost,machine'
const OLD_ROW = 'J-OLD,,x,generate.image,,,V01,higgsfield,FAILED,2026-01-01T00:00:00Z,queue,,hf-old,1,12,test-a'
const LIMITS = { perJobCostCeilingUsd: 5, costCeilingUsd: 20 }

let files // the CLI's result files
before(async () => {
  files = http.createServer((_req, res) => res.end(Buffer.from('not really a png')))
  await new Promise((r) => files.listen(0, '127.0.0.1', r))
  // One warm-up pass writes the model catalogue the rest share.
  const s = await sandbox([])
  await s.run()
  await s.close()
})
after(async () => {
  files.close()
  fs.rmSync(BASE, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
})

const job = (jobId, provider, extra = {}) => ({
  jobId, target: 'TST-EP001-SC001-SH0010', variant: 'V01', attempt: 1,
  model: provider === 'api' ? 'muse_image_2_0' : 'nano_banana_pro',
  prompt: `a quiet hall ${jobId}`, params: {}, refs: [], revisionNotes: [],
  enqueuedBy: 'test', machine: 'test-a', ...(provider && { provider }), ...extra,
})

async function sandbox(jobs, { api = LIMITS, cli = {} } = {}) {
  const dir = fs.mkdtempSync(path.join(BASE, 'p-'))
  const root = path.join(dir, 'tst')
  const q = path.join(root, '00_PROJECT', 'queue')
  for (const d of ['queue', 'review', 'registry', 'sync']) fs.mkdirSync(path.join(root, '00_PROJECT', d), { recursive: true })
  fs.writeFileSync(path.join(root, 'project.json'), JSON.stringify({ schema: 1, name: 'Test', slug: 'tst', code: 'TST', description: '', created: '2026-09-26' }))
  fs.writeFileSync(path.join(root, '00_PROJECT/registry/ENTITIES.csv'), 'id,short_id,kind,number,slug,name,family,status,canonical_variant,variant_count,folder,related,flags,description\n')
  fs.writeFileSync(path.join(root, '00_PROJECT/registry/ASSET_MANIFEST.csv'), 'filename,entity_id,variant,take,role,status,folder,source,original_name,added,notes\n')
  const ledgerFile = path.join(root, '00_PROJECT/sync/JOB_LEDGER.csv')
  fs.writeFileSync(ledgerFile, `${OLD_HEADER}\r\n${OLD_ROW}\r\n`)
  fs.writeFileSync(path.join(q, 'state.test-a.json'), JSON.stringify({ processedJobs: [], processedDecisions: [], spentCredits: 0 }))
  const queueFile = path.join(q, 'QUEUE.jsonl')
  fs.writeFileSync(queueFile, jobs.map((j) => JSON.stringify(j) + '\n').join(''))
  const config = path.join(dir, 'config.json')
  const setApi = (over) => fs.writeFileSync(config, JSON.stringify({ ...CONFIG, ...cli, api: { ...CONFIG.api, ...over } }))
  setApi(api)
  const stubDir = path.join(dir, 'stub')
  const stub = await startStubApi({ port: 0, dir: stubDir })
  const cliLog = path.join(dir, 'cli.jsonl')

  const env = {
    ...process.env,
    SHM_ROOT: root, SHM_PROJECTS: dir, SHM_MACHINE: 'test-a', SHM_GIT_GUARD: 'off',
    SHM_HIGGSFIELD_JS: STUB_CLI, SHM_HIGGSFIELD_API_BASE: stub.url, SHM_CONFIG: config, SHM_MODEL_CATALOG: CATALOG,
    HF_API_KEY: 'test-key-id', HF_API_SECRET: 'test-key-secret',
    STUB_LOG: cliLog, STUB_IMAGE: 'r.png', STUB_SERVE: `http://127.0.0.1:${files.address().port}`,
  }
  const jsonl = (file) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [])
  const start = (extraEnv = {}, args = []) => {
    const child = spawn(process.execPath, [WORKER, '--once', ...args], { env: { ...env, ...extraEnv }, windowsHide: true })
    let out = ''
    child.stdout.on('data', (d) => { out += d })
    child.stderr.on('data', (d) => { out += d })
    const done = new Promise((r) => child.on('close', (code) => r({ code, out })))
    return { child, done }
  }
  return {
    root, stub, stubDir, setApi, start,
    run: async () => {
      const r = await start().done
      assert.equal(r.code, 0, r.out)
      return r.out
    },
    state: () => JSON.parse(fs.readFileSync(path.join(q, 'state.test-a.json'), 'utf8')),
    queue: () => jsonl(queueFile),
    cliCalls: () => jsonl(cliLog).map((c) => c.args),
    ledger: () => parseLedger(fs.readFileSync(ledgerFile, 'utf8')).rows.filter((r) => r.job_id !== 'J-OLD'),
    ledgerText: () => fs.readFileSync(ledgerFile, 'utf8'),
    ledgerFile,
    stateFile: path.join(q, 'state.test-a.json'),
    queueFile,
    dir,
    slots: () => {
      const d = path.join(dir, '.generate-slots')
      return fs.existsSync(d) ? fs.readdirSync(d).filter((f) => f.endsWith('.lock')).sort() : []
    },
    sidecar: (hfId) => JSON.parse(fs.readFileSync(path.join(root, '09_OUTPUT/_staging', hfId, 'job.json'), 'utf8')),
    records: () => (fs.existsSync(path.join(q, 'api')) ? fs.readdirSync(path.join(q, 'api')).filter((f) => f.startsWith('J-')) : []),
    /** Submissions the fake received, and the distinct requests it made of them. */
    posts: () => stub.calls.filter((c) => c.method === 'POST' && /^\/(meta|xai|bytedance)\//.test(c.path)),
    flag: (name, text = '') => fs.writeFileSync(path.join(stubDir, name), text),
    unflag: (name) => fs.rmSync(path.join(stubDir, name), { force: true }),
    close: () => stub.close(),
  }
}

const made = (s) => new Set(s.posts().map((c) => c.requestId).filter(Boolean)).size
async function until(check, ms = 8000) {
  const end = Date.now() + ms
  while (!check()) {
    assert.ok(Date.now() < end, 'timed out waiting')
    await new Promise((r) => setTimeout(r, 25))
  }
}

describe('worker with both providers', { concurrency: true }, () => {
  test('one CLI and one API job: each through its own account, booked in its own unit, once', async () => {
    const s = await sandbox([job('J-CLI', null), job('J-API', 'api')])
    const out = await s.run()
    const [cli, api] = ['J-CLI', 'J-API'].map((id) => s.ledger().find((r) => r.job_id === id))
    assert.deepEqual([cli.state, cli.cost, cli.provider, cli.cost_usd], ['GENERATED', '12', 'cli', ''], out)
    assert.deepEqual([api.state, api.cost, api.provider, api.cost_usd], ['GENERATED', '', 'api', '0.01'], out)
    // The header grew; the old row was not padded or rewritten.
    assert.equal(s.ledgerText().split('\r\n')[0], `${OLD_HEADER},provider,cost_usd`)
    assert.equal(s.ledgerText().split('\r\n')[1], OLD_ROW)
    assert.deepEqual([s.state().spentCredits, s.state().spentUsd, s.state().quoted], [12, 0.01, {}])
    const a = s.sidecar(api.hf_job_id)
    assert.deepEqual([a.provider, a.costCredits, a.costUsd, a.candidates.length], ['api', null, 0.01, 1])
    const c = s.sidecar(cli.hf_job_id)
    assert.deepEqual([c.provider, c.costCredits, 'costUsd' in c], ['cli', 12, false])
    const create = s.cliCalls().find((x) => x[1] === 'create')
    assert.deepEqual(create.slice(0, 5), ['generate', 'create', 'nano_banana_pro', '--prompt', 'a quiet hall J-CLI'])
    assert.deepEqual(create.slice(-6), ['--wait', '--wait-timeout', CONFIG.waitTimeout, '--wait-interval', CONFIG.waitInterval, '--json'])
    assert.match(out, /COST J-CLI nano_banana_pro = 12 credits/)
    assert.match(out, /COST J-API muse_image_2_0 = \$0\.01/)
    assert.deepEqual(s.records(), [], 'the submission record is forgotten once the ledger has it')
    await s.run()
    assert.equal(made(s), 1)
    assert.equal(s.ledger().length, 2)
    await s.close()
  })

  test('unset and exceeded API limits hold API jobs only', async () => {
    const s = await sandbox([job('J-API', 'api'), job('J-CLI', 'cli')], { api: {} })
    s.setApi({ perJobCostCeilingUsd: null, costCeilingUsd: null })
    await s.run()
    assert.match(s.state().held['J-API'].reason, /^set the API spend limits/)
    assert.equal(s.state().held['J-API'].usd, 0.01)
    assert.equal(s.ledger()[0].job_id, 'J-CLI')
    s.setApi({ perJobCostCeilingUsd: 0.005, costCeilingUsd: 20 })
    await s.run()
    assert.match(s.state().held['J-API'].reason, /more than api\.perJobCostCeilingUsd/)
    s.setApi({ perJobCostCeilingUsd: 5, costCeilingUsd: 0.005 })
    await s.run()
    assert.match(s.state().held['J-API'].reason, /would pass api\.costCeilingUsd/)
    assert.equal(s.posts().length, 0)
    assert.equal(s.ledger().length, 1)
    await s.close()
  })

  test('a lost answer and a restart end in exactly one job on the API', async () => {
    const s = await sandbox([job('J-API', 'api')])
    s.flag('drop-response')
    const first = s.start()
    await until(() => s.posts().length > 0)
    first.child.kill()
    await first.done
    assert.equal(s.ledger().length, 0)
    assert.deepEqual(s.records(), ['J-API.json'])
    s.unflag('drop-response')
    await s.run()
    assert.equal(made(s), 1)
    assert.deepEqual(s.ledger().map((r) => [r.state, r.cost_usd]), [['GENERATED', '0.01']])
    assert.deepEqual(s.records(), [])
    await s.close()
  })

  test('a worker killed mid-poll resumes the request, even over the ceiling', async () => {
    const s = await sandbox([job('J-API', 'api')])
    s.flag('slow')
    const first = s.start()
    await until(() => s.stub.calls.some((c) => c.method === 'GET' && c.requestId))
    first.child.kill()
    await first.done
    s.unflag('slow')
    s.setApi({ perJobCostCeilingUsd: 0.001, costCeilingUsd: 0.001 })
    const out = await s.run()
    assert.equal(s.posts().length, 1, out)
    assert.deepEqual(s.ledger().map((r) => [r.state, r.cost_usd]), [['GENERATED', '0.01']], out)
    assert.deepEqual(s.records(), [])
    await s.close()
  })

  test('a request not finished in time keeps its record and is asked about again, not bought again', async () => {
    const s = await sandbox([job('J-API', 'api')], { api: { ...LIMITS, waitTimeout: '1s' } })
    s.flag('slow')
    const out = await s.run()
    assert.match(s.state().held['J-API'].reason, /^still at Higgsfield/, out)
    assert.deepEqual([s.ledger().length, s.records(), s.state().failedJobs], [0, ['J-API.json'], undefined])
    s.unflag('slow')
    await s.run()
    assert.deepEqual([s.posts().length, s.ledger().map((r) => r.state), s.records()], [1, ['GENERATED'], []])
    await s.close()
  })

  test('a paid take that will not download is fetched again, not written off', async () => {
    const s = await sandbox([job('J-API', 'api')])
    s.flag('fail-result')
    const out = await s.run()
    assert.match(s.state().held['J-API'].reason, /^made and paid for, but its file could not be downloaded/, out)
    assert.deepEqual([s.ledger().length, s.records()], [0, ['J-API.json']])
    s.unflag('fail-result')
    await s.run()
    assert.deepEqual([s.posts().length, s.ledger().map((r) => r.state), s.records()], [1, ['GENERATED'], []])
    assert.equal(s.sidecar(s.ledger()[0].hf_job_id).candidates.length, 1)
    await s.close()
  })

  test('a refusal after a lost answer keeps the record, counts the money and refuses Retry', async () => {
    let posts = 0
    const server = http.createServer((req, res) => {
      const json = (code, body) => res.writeHead(code, { 'content-type': 'application/json' }).end(JSON.stringify(body))
      if (req.url.startsWith('/estimate/')) return json(200, { usd: '0.01' })
      if (req.method === 'GET') return json(404, { detail: 'Request not found' })
      if (++posts === 1) return req.socket.destroy()
      return json(400, { detail: 'nope' })
    })
    await new Promise((r) => server.listen(0, '127.0.0.1', r))
    const at = { SHM_HIGGSFIELD_API_BASE: `http://127.0.0.1:${server.address().port}` }
    const s = await sandbox([job('J-API', 'api')])
    const r = await s.start(at).done
    assert.deepEqual([s.ledger().map((x) => x.state), s.records()], [['TIMED_OUT'], ['J-API.json']], r.out)
    const sent = posts
    fs.writeFileSync(path.join(s.root, '00_PROJECT/review/JOB_REQUESTS.jsonl'), JSON.stringify({ id: 'jr_retry1', ts: new Date().toISOString(), type: 'job.retry', jobId: 'J-API', provider: 'api', machine: 'test-a' }) + '\n')
    const again = await s.start(at).done
    server.closeAllConnections()
    server.close()
    assert.equal(posts, sent, again.out)
    assert.equal(s.queue().length, 1, again.out)
    await s.close()
  })

  test('a job another live worker is generating keeps its record', async () => {
    const s = await sandbox([job('J-API', 'api')])
    s.flag('slow')
    const first = s.start()
    await until(() => s.stub.calls.some((c) => c.method === 'GET' && c.requestId))
    fs.rmSync(path.join(s.root, '00_PROJECT/queue/worker.lock'), { force: true }) // the lost lock
    const second = await s.start().done
    assert.deepEqual([s.records(), s.state().processedJobs], [['J-API.json'], []], second.out)
    first.child.kill()
    await first.done
    s.unflag('slow')
    await s.run()
    assert.deepEqual([s.posts().length, s.ledger().map((r) => r.state)], [1, ['GENERATED']])
    await s.close()
  })

  test('a lost answer is not replayed with another API key', async () => {
    const s = await sandbox([job('J-API', 'api')])
    s.flag('drop-response')
    const first = s.start()
    await until(() => s.posts().length > 0)
    first.child.kill()
    await first.done
    s.unflag('drop-response')
    const sent = s.posts().length
    await s.start({ HF_API_KEY: 'other-key-id' }).done
    assert.equal(s.posts().length, sent)
    assert.match(s.state().held['J-API'].reason, /^this job was sent with a different API key/)
    await s.run()
    assert.deepEqual([made(s), s.ledger().map((r) => r.state)], [1, ['GENERATED']])
    await s.close()
  })

  test('401 holds, nsfw fails uncharged, an unknown provider is refused', async () => {
    const s = await sandbox([job('J-API', 'api'), job('J-BAD', 'web')])
    s.flag('fail-401')
    await s.run()
    assert.equal(s.state().held['J-API'].reason, 'the Higgsfield API key was not accepted')
    assert.match(s.state().failedJobs['J-BAD'].reason, /unknown provider 'web'/)
    assert.equal(s.ledger().length, 0)
    s.unflag('fail-401')
    s.flag('result-nsfw')
    await s.run()
    assert.deepEqual(s.ledger().map((r) => [r.job_id, r.state, r.provider]), [['J-API', 'FAILED', 'api']])
    assert.match(s.state().failedJobs['J-API'].reason, /nsfw/)
    assert.deepEqual([s.state().spentUsd, s.records()], [undefined, []])
    await s.close()
  })

  test('a revision takes the decision\'s provider, and is refused when that one lacks the model', async () => {
    const s = await sandbox([])
    const take = (hfId, model) => {
      const dir = path.join(s.root, '09_OUTPUT/_staging', hfId)
      fs.mkdirSync(dir, { recursive: true })
      fs.writeFileSync(path.join(dir, 'T01.png'), 'x')
      fs.writeFileSync(path.join(dir, 'job.json'), JSON.stringify({ jobId: `J-${hfId}`, hfJobId: hfId, target: 'TST-EP001-SC001-SH0010', variant: 'V01', model, prompt: 'p', params: {}, refs: [] }))
      return {
        id: `d-${hfId}`, verdict: 'denied', requeue: true, provider: 'api', machine: 'test-a', notes: 'darker',
        candidate: `09_OUTPUT/_staging/${hfId}/T01.png`, hfJobId: hfId, jobId: `J-${hfId}`, target: 'TST-EP001-SC001-SH0010', reviewer: 't',
      }
    }
    const decisions = [take('takeok', 'muse_image_2_0'), take('takeno', 'nano_banana_pro')]
    fs.writeFileSync(path.join(s.root, '00_PROJECT/review/REVIEW_LOG.jsonl'), decisions.map((d) => JSON.stringify(d) + '\n').join(''))
    await s.run()
    assert.deepEqual(s.queue().map((j) => [j.parentJobId, j.provider]), [['J-takeok', 'api']])
    assert.match(s.state().failedDecisions['d-takeno'], /not available through the Higgsfield API/)
    assert.ok(fs.existsSync(path.join(s.root, '09_OUTPUT/_staging/takeno/T01.png')), 'the take stays for review')
    await s.close()
  })

  test('every job in flight has its own slot, so the window ceiling counts them all', async () => {
    const four = (p) => [1, 2, 3, 4].map((n) => job(`J-${p}${n}`, p))
    const s = await sandbox(four('api'), { api: { perJobCostCeilingUsd: 5, costCeilingUsd: 0.025 } })
    s.flag('slow')
    const first = s.start()
    await until(() => Object.keys(s.state().held ?? {}).length === 2)
    assert.deepEqual(s.slots(), ['api-slot-1.lock', 'api-slot-2.lock'])
    s.unflag('slow')
    const { out } = await first.done
    assert.deepEqual([made(s), s.ledger().length, s.slots()], [2, 2, []], out)
    await s.close()

    const c = await sandbox(four('cli'), { cli: { costCeilingCredits: 30 } })
    const said = await c.run()
    assert.equal(c.ledger().length, 2, said)
    assert.equal(Object.keys(c.state().held).length, 2, said)
    await c.close()
  })

  test('a job whose record cannot be looked up holds alone', async () => {
    const s = await sandbox([job('J bad:id', 'api'), job('J-CLI', 'cli')])
    await s.run()
    assert.match(s.state().held['J bad:id'].reason, /not a job id/)
    assert.deepEqual(s.ledger().map((r) => r.job_id), ['J-CLI'])
    await s.close()
  })

  test('a quote left by a send that bought nothing is replaced', async () => {
    const s = await sandbox([job('J-API', 'api')])
    fs.writeFileSync(s.stateFile, JSON.stringify({ processedJobs: [], processedDecisions: [], spentCredits: 0, quoted: { 'J-API': 0.5 } }))
    await s.run()
    assert.deepEqual(s.ledger().map((r) => r.cost_usd), ['0.01'])
    await s.close()
  })

  test('a resumed job is filed with the text that was sent, not the one planned today', async () => {
    const s = await sandbox([job('J-API', 'api')])
    s.flag('slow')
    const first = s.start()
    await until(() => s.stub.calls.some((c) => c.method === 'GET' && c.requestId))
    first.child.kill()
    await first.done
    s.unflag('slow')
    fs.writeFileSync(s.queueFile, JSON.stringify(job('J-API', 'api', { prompt: 'changed since' })) + '\n')
    const out = await s.run()
    assert.equal(s.sidecar(s.ledger()[0].hf_job_id).prompt, 'a quiet hall J-API', out)
    assert.deepEqual(s.state().sent, {})
    await s.close()
  })

  test('a price service in trouble is asked once a pass, and CLI jobs still run', async () => {
    let estimates = 0
    const sick = http.createServer((req, res) => {
      const estimate = req.url.startsWith('/estimate/')
      if (estimate) estimates++
      res.writeHead(estimate ? 429 : 404, { 'content-type': 'application/json' }).end('{}')
    })
    await new Promise((r) => sick.listen(0, '127.0.0.1', r))
    const s = await sandbox([job('J-API1', 'api'), job('J-API2', 'api'), job('J-API3', 'api'), job('J-CLI', 'cli')])
    const r = await s.start({ SHM_HIGGSFIELD_API_BASE: `http://127.0.0.1:${sick.address().port}` }).done
    sick.closeAllConnections()
    sick.close()
    assert.equal(estimates, 1, r.out)
    assert.deepEqual(s.ledger().map((x) => x.job_id), ['J-CLI'], r.out)
    await s.close()
  })

  test('a landed take is still found when another job booked the first match meanwhile', async () => {
    const s = await sandbox([job('J-CLI', 'cli')])
    // A CLI whose create errors, and whose first list is overtaken by a ledger row for the first match.
    const fake = path.join(s.dir, 'fake-cli.js')
    const row = `J-OTHER,,x,generate.image,,,V01,higgsfield,GENERATED,2026-01-01T00:00:00Z,queue,,hf-a,1,12,test-b\r\n`
    fs.writeFileSync(fake, `
      const fs = require('fs')
      const args = process.argv.slice(2)
      const [cmd, sub, model] = args
      const fixture = JSON.parse(fs.readFileSync(${JSON.stringify(path.resolve(HERE, '..', 'scripts', 'stub-models.json'))}, 'utf8')).models
      const out = (o) => { process.stdout.write(JSON.stringify(o)); process.exit(0) }
      if (cmd === 'model' && sub === 'list') out(Object.values(fixture).map((m) => ({ display_name: m.display_name, job_type: m.job_type, type: m.type })))
      if (cmd === 'model') out(fixture[model])
      if (sub === 'cost') out({ credits: 12 })
      if (sub === 'create') { process.stderr.write('Error: 500 server error'); process.exit(1) }
      if (sub === 'list') {
        const ledger = ${JSON.stringify(s.ledgerFile)}
        if (!fs.readFileSync(ledger, 'utf8').includes('hf-a')) fs.appendFileSync(ledger, ${JSON.stringify(row)})
        out(['hf-a', 'hf-b'].map((id) => ({ id, job_type: 'nano_banana_pro', created_at: new Date().toISOString(), params: { prompt: 'a quiet hall J-CLI' } })))
      }
      if (cmd === 'auth') { process.stdout.write('token'); process.exit(0) }
      process.stdout.write('ok'); process.exit(0)
    `)
    const r = await s.start({ SHM_HIGGSFIELD_JS: fake }).done
    assert.equal(s.queue().find((j) => j.adoptHfJobId)?.adoptHfJobId, 'hf-b', r.out)
    await s.close()
  })

  test('a dry run prices both providers with the API limits unset', async () => {
    const s = await sandbox([job('J-API', 'api'), job('J-CLI', 'cli')], { api: { perJobCostCeilingUsd: null, costCeilingUsd: null } })
    const r = await s.start({}, ['--dry-run']).done
    assert.equal(r.code, 0, r.out)
    assert.match(r.out, /DRY-RUN TOTAL: 2 job\(s\), 12 credits \+ \$0\.01.*API: not set\/job, not set per/)
    assert.deepEqual([s.posts().length, s.ledger().length], [0, 0])
    await s.close()
  })

  test('money another project may already owe the API counts against the window', async () => {
    const s = await sandbox([job('J-API', 'api')])
    const other = path.join(s.dir, 'oth')
    const q = path.join(other, '00_PROJECT', 'queue')
    fs.mkdirSync(path.join(q, 'api'), { recursive: true })
    fs.writeFileSync(path.join(other, 'project.json'), JSON.stringify({ schema: 1, name: 'Other', slug: 'oth', code: 'OTH' }))
    fs.writeFileSync(path.join(q, 'state.test-a.json'), JSON.stringify({ processedJobs: [], quoted: { 'J-LOST': 19.995 } }))
    fs.writeFileSync(path.join(q, 'api', 'J-LOST.json'), '{}')
    await s.run()
    assert.match(s.state().held['J-API'].reason, /would pass api\.costCeilingUsd/)
    assert.equal(s.posts().length, 0)
    await s.close()
  })

  test('a sent job of another project with no known price stops new API purchases', async () => {
    for (const text of [null, '', '{"processedJobs":[]}']) {
      const s = await sandbox([job('J-API', 'api')])
      const q = path.join(s.dir, 'oth', '00_PROJECT', 'queue')
      fs.mkdirSync(path.join(q, 'api'), { recursive: true })
      fs.writeFileSync(path.join(s.dir, 'oth', 'project.json'), JSON.stringify({ schema: 1, name: 'Other', slug: 'oth', code: 'OTH' }))
      if (text !== null) fs.writeFileSync(path.join(q, 'state.test-a.json'), text)
      fs.writeFileSync(path.join(q, 'api', 'J-LOST.json'), '{}')
      await s.run()
      assert.match(s.state().held['J-API'].reason, /^an earlier API job is still unfinished/)
      assert.equal(s.posts().length, 0)
      await s.close()
    }
  })

  const oldRecord = (s, days) => {
    const dir = path.join(s.root, '00_PROJECT/queue/api')
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'J-API.json'), JSON.stringify({
      jobId: 'J-API', key: 'k', endpoint: 'meta/muse-image-2.0/text-to-image', body: { prompt: 'x' }, state: 'accepted',
      requestId: '11111111-1111-4111-8111-111111111111', statusUrl: null, createdAt: new Date(Date.now() - days * 24 * 3600_000).toISOString(),
    }))
  }

  test('a request Higgsfield no longer knows is held, then given up on after 8 days with its record kept', async () => {
    const s = await sandbox([job('J-API', 'api')])
    oldRecord(s, 1)
    await s.run()
    assert.match(s.state().held['J-API'].reason, /^Higgsfield does not know request/)
    assert.equal(s.ledger().length, 0)
    oldRecord(s, 9)
    await s.run()
    assert.deepEqual([s.ledger().map((r) => r.state), s.records(), s.posts().length], [['TIMED_OUT'], ['J-API.json'], 0])
    assert.match(s.state().failedJobs['J-API'].reason, /^given up after 8 days/)
    await s.close()
  })

  test('a crash after booking a perhaps-bought job keeps its record and says so', async () => {
    const s = await sandbox([job('J-API', 'api')])
    oldRecord(s, 9)
    fs.appendFileSync(s.ledgerFile, 'J-API,,x,generate.image,,,V01,higgsfield,TIMED_OUT,2026-01-01T00:00:00Z,queue,,,1,,test-a,api,0.01\r\n')
    await s.run()
    assert.deepEqual([s.records(), s.state().processedJobs], [['J-API.json'], ['J-API']])
    assert.match(s.state().failedJobs['J-API'].reason, /may already have been bought/)
    await s.close()
  })

  test('half a sandbox does not start', async () => {
    const s = await sandbox([])
    const r = await s.start({ SHM_HIGGSFIELD_JS: '' }).done
    assert.equal(r.code, 1)
    assert.match(r.out, /SHM_HIGGSFIELD_API_BASE is set without SHM_HIGGSFIELD_JS/)
    await s.close()
  })
})

test('an API draft is a real draft, and accepting it renders that same draft at 1080p', async () => {
  const s = await sandbox([job('J-DR', 'api', { model: 'seedance_2_5', stage: 'draft', params: { duration: 5, resolution: '480p' } })])
  try {
    await s.run()
    const [draft] = s.posts()
    assert.equal(draft.body.draft, true)
    assert.equal(draft.body.resolution, '480p')
    const hf = s.ledger()[0].hf_job_id
    const side = s.sidecar(hf)
    assert.equal(side.hfDraft, true)
    const days = (Date.parse(side.draftExpiresAt) - Date.now()) / 86400e3
    assert.ok(days > 6.9 && days <= 7, String(days))

    fs.appendFileSync(path.join(s.root, '00_PROJECT/review/REVIEW_LOG.jsonl'), JSON.stringify({
      id: 'rev_1', ts: new Date().toISOString(), reviewer: 't', machine: 'test-a', provider: 'api', verdict: 'accepted', notes: '', tags: [],
      candidate: `09_OUTPUT/_staging/${hf}/${side.candidates[0].file}`, jobId: 'J-DR', hfJobId: hf, target: side.target, variant: 'V01', take: 'T01', model: 'seedance_2_5',
    }) + '\n')
    await s.run()
    await s.run()
    const final = s.posts().at(-1)
    assert.equal(s.posts().length, 2, 'one draft, one finish')
    assert.match(final.path, /finalize-draft$/)
    assert.deepEqual(final.body, { draft_id: hf, resolution: '1080p' })
    const row = s.ledger().at(-1)
    assert.equal(row.state, 'GENERATED')
    assert.ok(Number(row.cost_usd) > 0)
    assert.equal(s.sidecar(row.hf_job_id).convertedFrom, hf)
  } finally { await s.close() }
})

test('accepting an API draft at 4k finishes that same draft in 4k', async () => {
  const s = await sandbox([job('J-DR4', 'api', { model: 'seedance_2_5', stage: 'draft', params: { duration: 5, resolution: '480p' } })])
  try {
    await s.run()
    const [draft] = s.posts()
    assert.equal(draft.body.draft, true)
    assert.equal(draft.body.resolution, '480p')
    const hf = s.ledger()[0].hf_job_id
    const side = s.sidecar(hf)
    assert.equal(side.hfDraft, true)
    const days = (Date.parse(side.draftExpiresAt) - Date.now()) / 86400e3
    assert.ok(days > 6.9 && days <= 7, String(days))

    fs.appendFileSync(path.join(s.root, '00_PROJECT/review/REVIEW_LOG.jsonl'), JSON.stringify({
      id: 'rev_1', ts: new Date().toISOString(), reviewer: 't', machine: 'test-a', provider: 'api', verdict: 'accepted', finalResolution: '4k', notes: '', tags: [],
      candidate: `09_OUTPUT/_staging/${hf}/${side.candidates[0].file}`, jobId: 'J-DR4', hfJobId: hf, target: side.target, variant: 'V01', take: 'T01', model: 'seedance_2_5',
    }) + '\n')
    await s.run()
    await s.run()
    const final = s.posts().at(-1)
    assert.equal(s.posts().length, 2, 'one draft, one finish')
    assert.match(final.path, /finalize-draft$/)
    assert.deepEqual(final.body, { draft_id: hf, resolution: '4k' })
    const row = s.ledger().at(-1)
    assert.equal(row.state, 'GENERATED')
    assert.equal(Number(row.cost_usd), 3.5, 'priced as 4k: 5 s at the stand-in rate')
    assert.equal(s.sidecar(row.hf_job_id).convertedFrom, hf)
  } finally { await s.close() }
})
