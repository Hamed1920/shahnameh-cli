import test from 'node:test'
import assert from 'node:assert/strict'
import { ago, stamp } from './when.ts'

const at = new Date(2026, 11, 28, 14, 32).getTime()
const MIN = 60_000

test('a stamp gives the clock time and how long ago', () => {
  assert.equal(stamp(at, at + 5_000), '14:32 · just now')
  assert.equal(stamp(at, at + 5 * MIN), '14:32 · 5 min ago')
  assert.equal(stamp(new Date(at).toISOString(), at + 180 * MIN), '14:32 · 3 h ago')
  assert.equal(stamp(at, at + 25 * 60 * MIN), '14:32 · 28 Dec')
})

test('a clock slightly behind never says a negative time', () => {
  assert.equal(ago(at, at - 9_000), 'just now')
})
