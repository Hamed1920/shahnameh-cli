import assert from 'node:assert/strict'
import { test } from 'node:test'
import { LEDGER_COLUMNS, ledgerRow, parseLedger, spentInWindow } from '../worker/lib/spend.mjs'

/**
 * The ceiling is the Higgsfield account's, so the window covers every project's
 * ledger rows at once. Only rows that actually generated count.
 */

const NOW = Date.parse('2026-09-17T12:00:00Z')
const hoursAgo = (h: number) => new Date(NOW - h * 3600_000).toISOString()

const rows = [
  // Shahnameh's ledger.
  { state: 'GENERATED', cost: '120', ingested: hoursAgo(1) },
  { state: 'GENERATED', cost: '80', ingested: hoursAgo(23.5) },
  { state: 'GENERATED', cost: '500', ingested: hoursAgo(25) }, // outside the window
  { state: 'FAILED', cost: '250', ingested: hoursAgo(2) }, // never charged
  // Another project's ledger, same account.
  { state: 'GENERATED', cost: '40', ingested: hoursAgo(3) },
  { state: 'GENERATED', cost: '', ingested: hoursAgo(4) }, // unpriced
  { state: 'GENERATED', cost: '10', ingested: 'not a date' },
]

test('adds up generated credits inside the window, across projects', () => {
  assert.equal(spentInWindow(rows, 24, NOW), 240)
})

test('a longer window reaches further back', () => {
  assert.equal(spentInWindow(rows, 48, NOW), 740)
})

test('no rows, no spend', () => {
  assert.equal(spentInWindow([], 24, NOW), 0)
})

const mixed: Record<string, string>[] = [
  { state: 'GENERATED', cost: '100', ingested: hoursAgo(1) }, // from before the provider column
  { state: 'GENERATED', cost: '10', provider: '', cost_usd: '', ingested: hoursAgo(1), machine: 'here' },
  { state: 'GENERATED', cost: '20', provider: 'cli', cost_usd: '', ingested: hoursAgo(1), machine: 'there' },
  { state: 'GENERATED', cost: '', provider: 'api', cost_usd: '0.1', ingested: hoursAgo(1), machine: 'here' },
  { state: 'TIMED_OUT', cost: '', provider: 'api', cost_usd: '0.2', ingested: hoursAgo(2), machine: 'there' },
  { state: 'FAILED', cost: '', provider: 'api', cost_usd: '9', ingested: hoursAgo(2), machine: 'here' },
  { state: 'GENERATED', cost: '', provider: 'api', cost_usd: '', ingested: hoursAgo(1), machine: 'here' }, // unpriced
  { state: 'GENERATED', cost: '', provider: 'api', cost_usd: '5', ingested: hoursAgo(30), machine: 'here' },
]

test('credits: rows with no provider are the CLI, this machine only, and no API dollar is added', () => {
  assert.equal(spentInWindow(mixed, 24, NOW, 'here'), 110)
  assert.equal(spentInWindow(mixed, 24, NOW, 'here', 'cli'), 110)
})

test('dollars: every machine counts, and no credit is added', () => {
  assert.equal(spentInWindow(mixed, 24, NOW, 'here', 'api'), 0.3)
  assert.equal(spentInWindow(mixed, 48, NOW, 'here', 'api'), 5.3)
})

test('a ledger row says one kind of money', () => {
  assert.deepEqual(LEDGER_COLUMNS, ['provider', 'cost_usd'])
  assert.deepEqual(ledgerRow('cli', { unit: 'credits', value: 37.5 }), { cost: '37.5', provider: 'cli', cost_usd: '' })
  assert.deepEqual(ledgerRow('cli', null), { cost: '', provider: 'cli', cost_usd: '' })
  assert.deepEqual(ledgerRow('api', { unit: 'usd', value: 0.1 + 0.2 }), { cost: '', provider: 'api', cost_usd: '0.3' })
  assert.deepEqual(ledgerRow('api', null), { cost: '', provider: 'api', cost_usd: '' })
  assert.throws(() => ledgerRow('api', { unit: 'credits', value: 1 }), /cannot be priced in credits/)
  assert.throws(() => ledgerRow('cli', { unit: 'usd', value: 1 }), /cannot be priced in usd/)
  assert.throws(() => ledgerRow('other' as 'cli', null), /unknown provider/)
})

const OLD = 'job_id,state,ingested,cost,machine'
const NEW = `${OLD},provider,cost_usd`
const at = hoursAgo(1)
const oldSide = [OLD, `A,GENERATED,${at},1,here`, `B,GENERATED,${at},2,here`]
const newSide = [NEW, `A,GENERATED,${at},1,here,,`, `N,GENERATED,${at},,there,api,0.5`]

test('a union-merged ledger loses no dollars and counts nothing twice, either way round', () => {
  for (const sides of [[oldSide, newSide], [newSide, oldSide]]) {
    const { header, rows } = parseLedger(sides.flat().join('\r\n') + '\r\n')
    assert.deepEqual(header, NEW.split(','))
    assert.deepEqual(rows.map((r) => r.job_id).sort(), ['A', 'B', 'N'])
    assert.equal(spentInWindow(rows, 24, NOW, 'here'), 3)
    assert.equal(spentInWindow(rows, 24, NOW, 'here', 'api'), 0.5)
  }
})

test('PowerShell quoting and a BOM on a header line are still a header', () => {
  const quoted = `\uFEFF"${OLD.split(',').join('","')}"`
  const { rows } = parseLedger([quoted, `"A","GENERATED","${at}","1","here"`, ...newSide].join('\r\n'))
  assert.equal(rows.length, 2)
  assert.equal(spentInWindow(rows, 24, NOW, 'here'), 1)
})

test('one header: rows are left exactly as written, repeats included', () => {
  const row = `A,GENERATED,${at},1,here`
  assert.equal(parseLedger([OLD, row, row].join('\n')).rows.length, 2)
  assert.deepEqual(parseLedger(''), { header: [], rows: [] })
})
