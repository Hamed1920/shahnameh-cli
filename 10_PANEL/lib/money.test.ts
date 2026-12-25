import assert from 'node:assert/strict'
import { test } from 'node:test'
import { amountOf, formatAmount, roundUsd, sameAmount, sumAmounts, unitOf, type Amount } from './money.ts'

const usd = (value: number): Amount => ({ unit: 'usd', value })
const cr = (value: number): Amount => ({ unit: 'credits', value })

test('the API is priced in dollars, everything else in credits', () => {
  assert.equal(unitOf('api'), 'usd')
  assert.equal(unitOf('cli'), 'credits')
  assert.equal(unitOf(undefined), 'credits')
})

test('the amount a record carries, whatever kind of record', () => {
  assert.deepEqual(amountOf({ credits: 45 }), cr(45))
  assert.deepEqual(amountOf({ costCredits: 37.5 }), cr(37.5))
  assert.deepEqual(amountOf({ total: 135 }), cr(135))
  assert.deepEqual(amountOf({ provider: 'api', usd: 0.094, credits: null }), usd(0.094))
  assert.deepEqual(amountOf({ provider: 'api', costUsd: 1.2, costCredits: null }), usd(1.2))
  assert.deepEqual(amountOf({ provider: 'api', totalUsd: 3, total: null }), usd(3))
  // Ledger rows, as parsed from CSV: everything is a string.
  assert.deepEqual(amountOf({ cost: '45', provider: 'cli', cost_usd: '' }), cr(45))
  assert.deepEqual(amountOf({ cost: '', provider: 'api', cost_usd: '0.5' }), usd(0.5))
  assert.deepEqual(amountOf({ cost: '12' }), cr(12))
  assert.deepEqual(amountOf({ credits: 0 }), cr(0))
})

test('unpriced is null, and an API record is never read as credits', () => {
  assert.equal(amountOf(null), null)
  assert.equal(amountOf({}), null)
  assert.equal(amountOf({ cost: '', cost_usd: '' }), null)
  assert.equal(amountOf({ total: 'soon' }), null)
  assert.equal(amountOf({ provider: 'api', credits: 45 }), null)
})

test('sums keep the two units apart and do not drift', () => {
  assert.deepEqual(sumAmounts([cr(10), usd(0.1), null, usd(0.2), cr(2.5), undefined]), { credits: 12.5, usd: 0.3 })
  assert.deepEqual(sumAmounts([]), { credits: 0, usd: 0 })
  assert.equal(roundUsd(0.1 + 0.2), 0.3)
  assert.equal(roundUsd(1.23456), 1.2346)
})

test('a price has moved only past half a credit or half a cent, and never across units', () => {
  assert.equal(sameAmount(cr(45), cr(45.5)), true)
  assert.equal(sameAmount(cr(45), cr(46)), false)
  assert.equal(sameAmount(usd(1), usd(1.004)), true)
  assert.equal(sameAmount(usd(1), usd(1.01)), false)
  assert.equal(sameAmount(usd(45), cr(45)), false)
  assert.equal(sameAmount(null, cr(1)), false)
})

test('formatting', () => {
  assert.equal(formatAmount(cr(45)), '45 credits')
  assert.equal(formatAmount(cr(1)), '1 credit')
  assert.equal(formatAmount(cr(6000)), '6,000 credits')
  assert.equal(formatAmount(usd(1.2)), '$1.20')
  assert.equal(formatAmount(usd(0.09)), '$0.09')
  assert.equal(formatAmount(usd(0.094)), '$0.094')
  assert.equal(formatAmount(usd(0)), '$0.00')
  assert.equal(formatAmount(usd(1234.5)), '$1,234.50')
  assert.equal(formatAmount(null), '')
})
