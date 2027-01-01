import assert from 'node:assert/strict'
import { test } from 'node:test'
import { addAmounts, apiLimitsNotice, estimateText, finalizeProblem, foldPrices, draftDeadline, newGenerationNote, priceText, providerConfig, recordProvider, totalsText } from './finalize.ts'

test('only a draft with its record and no final can be sent to 1080p', () => {
  assert.equal(finalizeProblem({ stage: 'draft', hasSidecar: true }), null)
  assert.match(finalizeProblem({ stage: 'final', hasSidecar: true })!, /Only a draft/)
  assert.match(finalizeProblem({ stage: null, hasSidecar: true })!, /Only a draft/)
  assert.match(finalizeProblem({ stage: 'draft', hasSidecar: false })!, /missing/)
})

import { finalLabel, finalsSummary, makeFinalLabel, otherFinalNote } from './finalize.ts'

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
  assert.equal(
    finalsSummary([{ version: 1, state: 'done', resolution: '1080p' }, { version: 2, state: 'generating', resolution: '4k' }]),
    '1080p v1 done, 4K v2 generating',
  )
  assert.equal(finalLabel({ state: 'done', version: 2, resolution: '4k' }), '4K v2 done')
  assert.equal(makeFinalLabel('attempt 6', 1, '1080p', true), 'Make a new 1080p from attempt 6 (1 already made)')
  assert.equal(makeFinalLabel('draft', 0, '4k', false), 'Make a new 4K from draft')
  assert.equal(makeFinalLabel('attempt 6', 0, '4k', true), 'Finish attempt 6 in 4K')
})

const usd = (value: number) => ({ unit: 'usd' as const, value })
const cr = (value: number) => ({ unit: 'credits' as const, value })

test('a price reads in its own unit, and a mixed total shows both', () => {
  assert.equal(priceText(cr(1200)), '1200 credits')
  assert.equal(priceText(usd(0.094)), '$0.094')
  assert.equal(estimateText(cr(45)), '≈ 45 credits')
  assert.equal(estimateText(null), 'priced by the worker before it runs')
  assert.equal(totalsText({ credits: 4065, usd: 0 }, (n) => String(n), false), '4065')
  assert.equal(totalsText({ credits: 4065, usd: 12.4 }), '4,065 credits + $12.40')
  assert.equal(totalsText({ credits: 37.5, usd: 1 }, (n) => String(n), false), '37.5 credits + $1.00')
  assert.equal(totalsText({ credits: 0, usd: 3 }), '$3.00')
  assert.deepEqual(addAmounts(cr(1), cr(2)), cr(3))
  assert.equal(addAmounts(cr(1), usd(2)), null)
})

test('a draft is finished only by the provider that made it, as a real draft, in time and once', () => {
  assert.equal(newGenerationNote('cli', 'cli'), null)
  assert.match(newGenerationNote('cli', 'cli', { hfDraft: false, expiresAt: null }) ?? '', /not made as a Seedance draft/)
  assert.match(newGenerationNote('api', 'cli') ?? '', /new generation and may differ/)
  const now = Date.parse('2026-12-28T12:00:00Z')
  const real = { hfDraft: true, expiresAt: '2027-01-04T12:00:00Z' }
  assert.equal(newGenerationNote('api', 'api', real, 0, now), null)
  assert.match(newGenerationNote('api', 'api') ?? '', /ordinary 480p/)
  assert.match(newGenerationNote('api', 'api', { hfDraft: false, expiresAt: null }, 0, now) ?? '', /ordinary 480p/)
  assert.match(newGenerationNote('api', 'api', { ...real, expiresAt: '2026-12-28T11:59:00Z' }, 0, now) ?? '', /seven days/)
  assert.match(newGenerationNote('api', 'api', real, 1, now) ?? '', /finished once/)
  assert.match(newGenerationNote('cli', 'api', real, 0, now) ?? '', /through the CLI/)
  assert.match(newGenerationNote('cli', 'api') ?? '', /draft was made through the Higgsfield API/)
  assert.equal(recordProvider({}), 'cli')
  assert.equal(recordProvider({ provider: 'api' }), 'api')
})

test('the seven-day deadline is stated on a real, unfinished API draft only', () => {
  const now = Date.parse('2026-12-28T12:00:00Z')
  const at = (iso: string) => ({ hfDraft: true, expiresAt: iso })
  const fresh = draftDeadline('api', at('2027-01-04T12:00:00Z'), 0, now)!
  assert.match(fresh.text, /7 days left.*exact video.*from scratch/)
  assert.equal(fresh.urgent, false)
  assert.deepEqual([draftDeadline('api', at('2026-12-29T12:00:00Z'), 0, now)!.urgent, /24 hours left/.test(draftDeadline('api', at('2026-12-29T12:00:00Z'), 0, now)!.text)], [true, true])
  assert.match(draftDeadline('api', at('2026-12-28T11:00:00Z'), 0, now)!.text, /ended on/)
  assert.equal(draftDeadline('api', at('2027-01-04T12:00:00Z'), 1, now), null)
  assert.equal(draftDeadline('api', { hfDraft: false, expiresAt: null }, 0, now), null)
  assert.equal(draftDeadline('cli', at('2027-01-04T12:00:00Z'), 0, now), null)
})

test('a credit price is never offered as a dollar estimate, or the reverse', () => {
  const rows = [
    { at: '2', key: 'm|480p', amount: cr(40) },
    { at: '3', key: 'm|480p', amount: usd(0.5) },
    { at: '1', key: 'm|480p', amount: cr(30) },
  ]
  assert.deepEqual(foldPrices(rows, 'cli').get('m|480p'), cr(40))
  assert.deepEqual(foldPrices(rows, 'api').get('m|480p'), usd(0.5))
  assert.equal(foldPrices(rows.filter((r) => r.amount.unit === 'credits'), 'api').size, 0)
})

test('the CLI settings are the file as it is; the API has its own models', () => {
  const cfg = { pinnedModels: ['a'], defaultImageModel: 'nano_banana_pro', aspectRatios: ['16:9'], api: { pinnedModels: ['seedance_2_5'], defaultImageModel: 'grok_image_2_0' } }
  assert.equal(providerConfig(cfg, 'cli'), cfg)
  const api = providerConfig(cfg, 'api')
  assert.deepEqual([api.pinnedModels, api.defaultImageModel, api.defaultVideoModel], [['seedance_2_5'], 'grok_image_2_0', 'seedance_2_5'])
  assert.deepEqual(api.aspectRatios, ['16:9'])
})

test('missing or nonsense API limits are said; two positive numbers are not', () => {
  for (const api of [undefined, {}, { perJobCostCeilingUsd: 5, costCeilingUsd: null }, { perJobCostCeilingUsd: 0, costCeilingUsd: 10 }, { perJobCostCeilingUsd: '5', costCeilingUsd: 10 }]) {
    assert.match(apiLimitsNotice({ api }) ?? '', /No dollar limits are set/)
  }
  assert.equal(apiLimitsNotice({ api: { perJobCostCeilingUsd: 5, costCeilingUsd: 50 } }), null)
})

test('a retry says when it will not run the way it did', async () => {
  const { retryNote, batchPricedTitle } = await import('./finalize.ts')
  assert.equal(retryNote('cli', 'cli'), null)
  assert.match(retryNote('cli', 'api')!, /API.*dollars/)
  assert.match(retryNote('api', 'cli')!, /CLI.*credits/)
  assert.match(retryNote('cli', 'api', 'x is not available through the Higgsfield API; switch to CLI for this model')!, /switch to CLI/)
  assert.equal(batchPricedTitle({ unit: 'credits', value: 1 }), 'Batch priced: 1 credits')
  assert.equal(batchPricedTitle({ unit: 'usd', value: 4 }), 'Batch priced: $4.00')
})
