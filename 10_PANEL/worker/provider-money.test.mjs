import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

/**
 * The spend window per provider, read from real ledger files across two projects,
 * including one git has union-merged. project.mjs reads SHM_ROOT when imported,
 * so it is imported once the sandbox exists.
 */

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'fmfd-money-'))
const ROOT = path.join(TMP, 'tst')
const AT = new Date(Date.now() - 3600_000).toISOString()

const OLD = 'job_id,content_hash,author,type,target,resolved_target,variant,engine,state,ingested,source_file,parent_job_id,hf_job_id,attempt,cost,machine'
const NEW = `${OLD},provider,cost_usd`
const oldRow = (id, cost, machine) => `${id},,t,generate.video,X,X,V01,higgsfield,GENERATED,${AT},queue,,,1,${cost},${machine}`
const cliRow = (id, cost, machine) => `${oldRow(id, cost, machine)},cli,`
const apiRow = (id, usd, machine) => `${oldRow(id, '', machine)},api,${usd}`
const file = (...lines) => lines.join('\r\n') + '\r\n'

const ledger = (slug) => path.join(TMP, slug, '00_PROJECT', 'sync', 'JOB_LEDGER.csv')

let project
let spend

before(async () => {
  for (const [slug, code] of [['tst', 'TST'], ['two', 'TWO']]) {
    fs.mkdirSync(path.dirname(ledger(slug)), { recursive: true })
    fs.writeFileSync(path.join(TMP, slug, 'project.json'), JSON.stringify({ schema: 1, name: slug, slug, code }))
  }
  // One project never upgraded its ledger; the other has both providers.
  fs.writeFileSync(ledger('tst'), file(OLD, oldRow('A', 10, 'test-a'), oldRow('B', 20, 'test-b')))
  fs.writeFileSync(ledger('two'), file(NEW, cliRow('C', 5, 'test-a'), apiRow('D', 0.25, 'test-a'), apiRow('E', 0.5, 'test-b')))
  process.env.SHM_ROOT = ROOT
  process.env.SHM_PROJECTS = TMP
  process.env.SHM_MACHINE = 'test-a'
  project = await import('./lib/project.mjs')
  spend = await import('./lib/spend.mjs')
})

after(() => fs.rmSync(TMP, { recursive: true, force: true }))

test('the API has its own folder in the queue', () => {
  assert.equal(project.P.apiJobs, path.join(project.P.queueDir, 'api'))
})

test('credits are this machine\'s, dollars every machine\'s, across every project', async () => {
  assert.equal(await project.spentWithin(24), 15)
  assert.equal(await project.spentWithin(24, 'cli'), 15)
  assert.equal(await project.spentWithin(24, 'api'), 0.75)
})

test('a provider it does not know is refused, not read as nothing spent', async () => {
  await assert.rejects(() => project.spentWithin(24, 'apii'), /unknown provider/)
})

test('git\'s union merge of an upgraded ledger with an un-upgraded one', (t) => {
  const dir = path.join(TMP, 'merge')
  fs.mkdirSync(dir)
  const base = [oldRow('A', 1, 'test-a'), oldRow('B', 2, 'test-a')]
  fs.writeFileSync(path.join(dir, 'base'), file(OLD, ...base))
  // What a header upgrade through writeCsv does: every old row gains two empty fields.
  fs.writeFileSync(path.join(dir, 'new'), file(NEW, ...base.map((r) => `${r},,`), apiRow('N', 0.5, 'test-b')))
  fs.writeFileSync(path.join(dir, 'old'), file(OLD, ...base, oldRow('O', 4, 'test-a')))
  for (const [ours, theirs] of [['new', 'old'], ['old', 'new']]) {
    let merged
    try {
      merged = execFileSync('git', ['merge-file', '-p', '--union', ours, 'base', theirs], { cwd: dir, encoding: 'utf8' })
    } catch (e) {
      if (e.code === 'ENOENT') return t.skip('git is not installed')
      throw e
    }
    const { rows } = spend.parseLedger(merged)
    assert.deepEqual(rows.map((r) => r.job_id).sort(), ['A', 'B', 'N', 'O'], `${ours} first:\n${merged}`)
    assert.equal(spend.spentInWindow(rows, 24, Date.now(), 'test-a'), 7)
    assert.equal(spend.spentInWindow(rows, 24, Date.now(), 'test-a', 'api'), 0.5)
  }
})

test('a price that is not a number never reaches the ledger', () => {
  for (const [provider, unit] of [['cli', 'credits'], ['api', 'usd']]) {
    for (const value of [NaN, Infinity, undefined, null]) {
      assert.throws(() => spend.ledgerRow(provider, { unit, value }), /cannot be priced/)
    }
    assert.equal(spend.ledgerRow(provider, null).cost_usd, '')
  }
})

test('Ingest-Jobs refuses to rewrite a ledger that would lose dollars', { skip: process.platform !== 'win32' }, () => {
  const script = fileURLToPath(new URL('../../tools/Ingest-Jobs.ps1', import.meta.url))
  const run = (name, lines) => {
    const root = path.join(TMP, `ingest-${name}`)
    const reg = path.join(root, '00_PROJECT', 'registry')
    const sync = path.join(root, '00_PROJECT', 'sync')
    fs.mkdirSync(reg, { recursive: true })
    fs.mkdirSync(sync, { recursive: true })
    fs.writeFileSync(path.join(root, 'project.json'), JSON.stringify({ schema: 1, name, slug: `ingest-${name}`, code: 'ING' }))
    fs.writeFileSync(path.join(reg, 'ENTITIES.csv'), file('id,short_id,kind,number,slug,name,family,status,canonical_variant,variant_count,folder,related,flags,description'))
    fs.writeFileSync(path.join(reg, 'ASSET_MANIFEST.csv'), file('asset_id,entity_id,path,status'))
    fs.writeFileSync(path.join(sync, 'JOB_LEDGER.csv'), file(...lines))
    const jobs = path.join(root, 'job.txt')
    // LF only: the script's END SHM-JOB pattern does not match a CRLF line.
    fs.writeFileSync(jobs, ['=== SHM-JOB ===', 'job_id: J-20261225-001', 'type: register.entity', 'target: NEW/PRP/LAMP', '=== END SHM-JOB ===', ''].join('\n'))
    let out
    let code = 0
    try {
      out = execFileSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script, '-Path', jobs], { env: { ...process.env, SHM_ROOT: root }, encoding: 'utf8' })
    } catch (e) {
      out = String(e.stdout)
      code = e.status
    }
    return { code, out, ledger: fs.readFileSync(path.join(sync, 'JOB_LEDGER.csv'), 'utf8'), entities: fs.readFileSync(path.join(reg, 'ENTITIES.csv'), 'utf8') }
  }

  for (const [name, lines, why, fix] of [
    ['two', [OLD, oldRow('A', 1, 'm'), NEW, apiRow('D', 0.25, 'm')], /more than one header line/, /longest header line .* on the first line, delete the other header lines and any repeated rows/],
    // One header left, but below a row: the rewrite would take that row for the header.
    ['mid', [oldRow('A', 1, 'm'), NEW, apiRow('D', 0.25, 'm')], /does not start with its header line/, /on the first line/],
    ['wide', [OLD, apiRow('D', 0.25, 'm')], /wider than its header/, /ends in machine,provider,cost_usd/],
  ]) {
    const r = run(name, lines)
    assert.equal(r.code, 1, r.out)
    assert.match(r.out, why)
    assert.match(r.out, fix)
    assert.equal(r.ledger, file(...lines))
    assert.ok(!r.entities.includes('LAMP'), 'nothing else was written either')
  }
  for (const [name, lines] of [['new', [NEW, apiRow('D', 0.25, 'm')]], ['old', [OLD, oldRow('A', 1, 'm')]]]) {
    const r = run(name, lines)
    assert.equal(r.code, 0, r.out)
    assert.match(r.ledger, /J-20261225-001/)
    if (name === 'new') assert.match(r.ledger, /"api","0.25"/)
  }
})
