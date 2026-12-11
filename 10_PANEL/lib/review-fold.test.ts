import assert from 'node:assert/strict'
import { test } from 'node:test'
import { foldReopened } from './review-fold.ts'

const d = (id: string, candidate: string, verdict: string) => ({ id, candidate, verdict })

test('a reopen puts a discarded take back undecided; other takes and later decisions stand', () => {
  const log = [
    d('r1', 'a.mp4', 'discarded'),
    d('r2', 'b.mp4', 'discarded'),
    d('r3', 'a.mp4', 'reopened'),
  ]
  assert.deepEqual(foldReopened(log).map((x) => x.id), ['r2'])
  // Decided again after the reopen: that decision is what stands.
  assert.deepEqual(foldReopened([...log, d('r4', 'a.mp4', 'accepted')]).map((x) => x.id), ['r2', 'r4'])
})
