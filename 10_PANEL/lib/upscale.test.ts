import { test } from 'node:test'
import assert from 'node:assert/strict'
import { finishInstead, foldUpscales, upscaleProblem } from './upscale.ts'

const ask = (id: string) => ({ id, type: 'upscale.price', hfJobId: 'hf1234', take: 'T01' })
const fold = (p: Partial<Parameters<typeof foldUpscales>[0]>) => foldUpscales({
  requests: [], results: [], queue: [], processed: new Set(), generating: new Set(), failed: {}, held: {}, ...p,
}).get('hf1234/T01')

test('an upscale goes from price to done, and a finished one is not replaced', () => {
  const requests = [ask('r1')]
  const results = [{ reqId: 'r1', event: 'upscale.priced', credits: 12 }]
  const queue = [{ jobId: 'J1', upscale: { priceId: 'r1' } }]
  assert.equal(fold({ requests })?.state, 'pricing')
  assert.deepEqual(fold({ requests, results }), { priceId: 'r1', state: 'priced', price: { unit: 'credits', value: 12 }, reason: null })
  assert.deepEqual(fold({ requests, results: [{ reqId: 'r1', event: 'upscale.priced', usd: 0.4132 }] })?.price, { unit: 'usd', value: 0.4132 })
  const approved = [...requests, { id: 'r2', type: 'upscale.approve', priceId: 'r1' }]
  assert.equal(fold({ requests: approved, results })?.state, 'sending')
  assert.equal(fold({ requests: approved, results, queue })?.state, 'queued')
  assert.equal(fold({ requests: approved, results, queue, generating: new Set(['J1']) })?.state, 'generating')
  assert.equal(fold({ requests: [...approved, ask('r3')], results, queue, processed: new Set(['J1']) })?.state, 'done')
})

test('a refusal and a failure say why, and asking again replaces them', () => {
  const requests = [ask('r1'), { id: 'r2', type: 'upscale.approve', priceId: 'r1' }]
  const refused = [{ reqId: 'r2', event: 'rejected', reason: 'the price moved' }]
  assert.deepEqual(fold({ requests, results: refused }), { priceId: 'r1', state: 'refused', price: null, reason: 'the price moved' })
  assert.equal(fold({ requests: [...requests, ask('r3')], results: refused })?.priceId, 'r3')
  assert.equal(fold({ requests, queue: [{ jobId: 'J1', upscale: { priceId: 'r1' } }], processed: new Set(['J1']), failed: { J1: { reason: 'no' } } })?.reason, 'no')
})

test('a 4k take, and API mode with no BytePlus key, say why there is no upscale', () => {
  assert.match(upscaleProblem({ resolution: '4k', provider: 'cli', byteplusKey: false })!, /already 4K/)
  assert.match(upscaleProblem({ resolution: '1080p', provider: 'api', byteplusKey: false })!, /BYTEPLUS_MEDIAKIT_API_KEY/)
  assert.equal(upscaleProblem({ resolution: '1080p', provider: 'api', byteplusKey: true }), null)
  assert.equal(upscaleProblem({ resolution: '1080p', provider: 'cli', byteplusKey: false }), null)
})

test('a draft that can still be finished is finished, not upscaled; any other video may be', () => {
  const now = Date.parse('2027-01-01T12:00:00Z')
  const draft = { stage: 'draft', hfDraft: true, expiresAt: null, finals: 0 }
  assert.equal(finishInstead(draft, now), true)
  assert.equal(finishInstead({ ...draft, stage: 'final' }, now), false)
  assert.equal(finishInstead({ ...draft, hfDraft: false }, now), false, 'an ordinary 480p')
  assert.equal(finishInstead({ ...draft, finals: 1 }, now), false, 'finished before')
  assert.equal(finishInstead({ ...draft, expiresAt: '2026-12-31T12:00:00Z' }, now), false, 'past its seven days')
})
