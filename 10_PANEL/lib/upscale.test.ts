import { test } from 'node:test'
import assert from 'node:assert/strict'
import { foldUpscales, upscaleProblem } from './upscale.ts'

const ask = (id: string) => ({ id, type: 'upscale.price', hfJobId: 'hf1234', take: 'T01' })
const fold = (p: Partial<Parameters<typeof foldUpscales>[0]>) => foldUpscales({
  requests: [], results: [], queue: [], processed: new Set(), generating: new Set(), failed: {}, held: {}, ...p,
}).get('hf1234/T01')

test('an upscale goes from price to done, and a finished one is not replaced', () => {
  const requests = [ask('r1')]
  const results = [{ reqId: 'r1', event: 'upscale.priced', credits: 12 }]
  const queue = [{ jobId: 'J1', upscale: { priceId: 'r1' } }]
  assert.equal(fold({ requests })?.state, 'pricing')
  assert.deepEqual(fold({ requests, results }), { priceId: 'r1', state: 'priced', credits: 12, reason: null })
  const approved = [...requests, { id: 'r2', type: 'upscale.approve', priceId: 'r1' }]
  assert.equal(fold({ requests: approved, results })?.state, 'sending')
  assert.equal(fold({ requests: approved, results, queue })?.state, 'queued')
  assert.equal(fold({ requests: approved, results, queue, generating: new Set(['J1']) })?.state, 'generating')
  assert.equal(fold({ requests: [...approved, ask('r3')], results, queue, processed: new Set(['J1']) })?.state, 'done')
})

test('a refusal and a failure say why, and asking again replaces them', () => {
  const requests = [ask('r1'), { id: 'r2', type: 'upscale.approve', priceId: 'r1' }]
  const refused = [{ reqId: 'r2', event: 'rejected', reason: 'the price moved' }]
  assert.deepEqual(fold({ requests, results: refused }), { priceId: 'r1', state: 'refused', credits: null, reason: 'the price moved' })
  assert.equal(fold({ requests: [...requests, ask('r3')], results: refused })?.priceId, 'r3')
  assert.equal(fold({ requests, queue: [{ jobId: 'J1', upscale: { priceId: 'r1' } }], processed: new Set(['J1']), failed: { J1: { reason: 'no' } } })?.reason, 'no')
})

test('a 4k take and API mode say why there is no upscale', () => {
  assert.match(upscaleProblem({ resolution: '4k', provider: 'cli' })!, /already 4K/)
  assert.match(upscaleProblem({ resolution: '1080p', provider: 'api' })!, /CLI only/)
  assert.equal(upscaleProblem({ resolution: '1080p', provider: 'cli' }), null)
})
