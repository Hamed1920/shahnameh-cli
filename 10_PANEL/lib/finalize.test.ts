import assert from 'node:assert/strict'
import { test } from 'node:test'
import { finalizeProblem } from './finalize.ts'

test('only a draft with its record and no final can be sent to 1080p', () => {
  assert.equal(finalizeProblem({ stage: 'draft', hasSidecar: true }), null)
  assert.match(finalizeProblem({ stage: 'final', hasSidecar: true })!, /Only a draft/)
  assert.match(finalizeProblem({ stage: null, hasSidecar: true })!, /Only a draft/)
  assert.match(finalizeProblem({ stage: 'draft', hasSidecar: false })!, /missing/)
})

import { finalLabel, finalsSummary, makeAnotherLabel, otherFinalNote } from './finalize.ts'

test('chip label and the note near Accept', () => {
  assert.equal(finalLabel({ state: 'queued' }), '1080p queued')
  assert.equal(otherFinalNote(8, [{ number: 8, jobId: 'J-1', state: 'queued' }]), null)
  assert.equal(
    otherFinalNote(8, [{ number: 6, jobId: 'J-6', state: 'queued' }]),
    'A 1080p of attempt 6 (queued, J-6) already exists from this plan. Accepting attempt 8 queues another.',
  )
})

test('versions: labels, summary, and the confirm wording', () => {
  assert.equal(finalLabel({ state: 'done', version: 2 }), '1080p v2 done')
  assert.equal(finalsSummary([]), '')
  assert.equal(finalsSummary([{ version: 1, state: 'done' }, { version: 2, state: 'generating' }]), '1080p v1 done, v2 generating')
  assert.equal(makeAnotherLabel(6, 1), 'Make another 1080p of attempt 6 (1 already made)')
  assert.equal(makeAnotherLabel(6, 0), 'Send attempt 6 to 1080p')
})
