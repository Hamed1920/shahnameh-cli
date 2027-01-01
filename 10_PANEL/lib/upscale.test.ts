import { test } from 'node:test'
import assert from 'node:assert/strict'
import { decidedUpscale, finishInstead, foldUpscales, upscaleProblem } from './upscale.ts'

const ask = (id: string) => ({ id, type: 'upscale.price', hfJobId: 'hf1234', take: 'T01' })
const fold = (p: Partial<Parameters<typeof foldUpscales>[0]>) => foldUpscales({
  requests: [], results: [], queue: [], processed: new Set(), generating: new Set(), failed: {}, held: {}, ...p,
}).get('hf1234/T01')?.at(-1)

test('an upscale goes from price to done, and one under way stands', () => {
  const requests = [ask('r1')]
  const results = [{ reqId: 'r1', event: 'upscale.priced', credits: 12 }]
  const queue = [{ jobId: 'J1', upscale: { priceId: 'r1' } }]
  assert.equal(fold({ requests })?.state, 'pricing')
  assert.deepEqual(fold({ requests, results }), { priceId: 'r1', state: 'priced', price: { unit: 'credits', value: 12 }, estimated: false, tool: 'bytedance', jobId: null, reason: null })
  assert.deepEqual(fold({ requests, results: [{ reqId: 'r1', event: 'upscale.priced', usd: 0.4132 }] })?.price, { unit: 'usd', value: 0.4132 })
  const approved = [...requests, { id: 'r2', type: 'upscale.approve', priceId: 'r1' }]
  assert.equal(fold({ requests: approved, results })?.state, 'sending')
  assert.equal(fold({ requests: approved, results, queue })?.state, 'queued')
  assert.equal(fold({ requests: approved, results, queue, generating: new Set(['J1']) })?.state, 'generating')
  assert.deepEqual([fold({ requests: approved, results, queue, processed: new Set(['J1']) })].map((v) => [v?.state, v?.jobId]), [['done', 'J1']])
  assert.equal(fold({ requests: [...approved, ask('r3')], results, queue })?.priceId, 'r1', 'one under way stands')
})

test('a refusal and a failure say why, and asking again replaces them', () => {
  const requests = [ask('r1'), { id: 'r2', type: 'upscale.approve', priceId: 'r1' }]
  const refused = [{ reqId: 'r2', event: 'rejected', reason: 'the price moved' }]
  assert.deepEqual(fold({ requests, results: refused }), { priceId: 'r1', state: 'refused', price: null, estimated: false, tool: 'bytedance', jobId: null, reason: 'the price moved' })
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

test('Decided offers an upscale of an accepted, finished video and of nothing else', () => {
  const now = Date.parse('2027-01-01T12:00:00Z')
  const e = {
    decision: { verdict: 'accepted', candidate: '09_OUTPUT/_staging/hf1/T02.mp4', hfJobId: 'hf1', jobId: 'J1' },
    status: 'applied', file: '07_EPISODES/a.mp4', stage: 'final' as 'final' | 'draft' | null, upscaled: false, finalsMade: 0, draftInfo: { hfDraft: false, expiresAt: null as string | null },
  }
  assert.deepEqual(decidedUpscale(e, now), { hfJobId: 'hf1', take: 'T02', jobId: 'J1', file: '07_EPISODES/a.mp4' })
  for (const no of [
    { upscaled: true }, { file: null }, { file: '04_PROPS/a.png' }, { status: 'waiting' }, { decision: { ...e.decision, verdict: 'denied' } },
    { stage: 'draft' as const, draftInfo: { hfDraft: true, expiresAt: null } }, { stage: 'draft' as const, finalsMade: 1 },
  ]) assert.equal(decidedUpscale({ ...e, ...no }, now), null, JSON.stringify(no))
  assert.ok(decidedUpscale({ ...e, stage: 'draft', draftInfo: { hfDraft: true, expiresAt: '2026-12-31T12:00:00Z' } }, now), 'past its seven days')
})

test('each tool stands on its own: a second can be priced while the first is running', () => {
  const requests = [ask('r1'), { id: 'r2', type: 'upscale.approve', priceId: 'r1' }, { ...ask('r3'), tool: 'topaz' }]
  const results = [{ reqId: 'r1', event: 'upscale.priced', credits: 3 }, { reqId: 'r3', event: 'upscale.priced', credits: 4, estimated: true }]
  const views = foldUpscales({
    requests, results, queue: [{ jobId: 'J1', upscale: { priceId: 'r1' } }], processed: new Set(), generating: new Set(['J1']), failed: {}, held: {},
  }).get('hf1234/T01')
  assert.deepEqual(views?.map((v) => [v.tool, v.state, v.estimated, v.jobId]), [['bytedance', 'generating', false, 'J1'], ['topaz', 'priced', true, null]])
})
