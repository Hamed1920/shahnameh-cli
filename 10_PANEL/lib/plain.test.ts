import assert from 'node:assert/strict'
import { test } from 'node:test'
import { plainReason } from './plain.ts'

test('the worker\'s ceiling reasons lose their config keys', () => {
  assert.equal(
    plainReason('320 credits is more than perJobCostCeilingCredits 250'),
    'Costs 320 credits, more than the 250 one job may cost. Change the settings, or raise the limit.',
  )
  const window = plainReason('90 credits would pass costCeilingCredits 3000 for the last 24 h (2950 spent across all projects); it runs once older spend leaves the window')
  assert.match(window, /^Costs 90 credits, and 2,950 of the 3,000 allowed in 24 hours are spent\./)
  assert.doesNotMatch(window, /costCeilingCredits/)
})

test('CLI problems say what is wrong, not which command to type', () => {
  assert.equal(plainReason('the Higgsfield CLI is not signed in: run higgsfield auth login'), 'Higgsfield is not signed in on this computer.')
  assert.equal(
    plainReason('could not be priced, so it will not generate: no Higgsfield workspace is selected: run higgsfield workspace list, then higgsfield workspace set <id>'),
    'Higgsfield could not price it, so it will not run: Higgsfield needs a workspace chosen on this computer before it can run anything.',
  )
})

test('a reason nothing recognises is shown as the worker wrote it', () => {
  assert.equal(plainReason('archive entry X not found or already restored'), 'Archive entry X not found or already restored')
  assert.equal(plainReason(''), '')
  assert.equal(plainReason(null), '')
})

test('API holds and failures read as sentences, without config keys or file paths', () => {
  const reasons = [
    'set the API spend limits (api.perJobCostCeilingUsd and api.costCeilingUsd in worker/config.json) before anything generates through the API',
    '$4.20 is more than api.perJobCostCeilingUsd $2.00',
    '$1.20 would pass api.costCeilingUsd $50.00 for the last 24 h ($49.50 spent or running across all projects); it runs once older spend leaves the window',
    '$12.00 is more than the $3.50 left under api.costCeilingUsd for the last 24 h; the worker holds the rest',
    'no Higgsfield API key is set: add HF_API_KEY and HF_API_SECRET to 10_PANEL/.env.local',
    "DO NOT RETRY BLINDLY: Higgsfield says this job's Idempotency-Key was already used; the record is kept in queue/api/J-1.json",
    'the Higgsfield API may or may not have accepted this job (HTTP 502); it is sent again with the same key, so it cannot be bought twice',
    'the submission record queue/api/J-1.json is damaged, so it is not known whether this job was bought: check the console',
  ]
  for (const r of reasons) {
    const said = plainReason(r)
    assert.doesNotMatch(said, /api\.|HF_API|queue\/api|Idempotency|config\.json/, r)
  }
  assert.match(plainReason(reasons[1]), /^Costs \$4\.20, more than the \$2\.00 one job may cost/)
  assert.match(plainReason(reasons[2]), /\$49\.50 of the \$50\.00 allowed through the API in 24 hours/)
  assert.equal(plainReason('the Higgsfield API refused the request (HTTP 400): duration is too long'), 'Higgsfield refused this request: duration is too long')
})

test('no new API reason reaches a person with an error code, a path or a status number', () => {
  const reasons = [
    'its submission record could not be checked, so it is not sent: EACCES',
    'could not reach the Higgsfield API (ECONNREFUSED)',
    'the Higgsfield API did not answer in time',
    'uploading a.png did not work (HTTP 500); it is tried again shortly',
    'uploading a.png did not work: could not reach the Higgsfield API (ECONNREFUSED)',
    'the Higgsfield API could not take an upload (HTTP 503); it is tried again shortly (correlation id abc)',
    'the Higgsfield API answered HTTP 500 (correlation id abc)',
    'the Higgsfield API is at its limit for this account; it goes again shortly (correlation id abc)',
    'this model is not taking requests just now; it goes again shortly',
    'the Higgsfield API refused for lack of funds: add funds in the Higgsfield console',
    'the Higgsfield API refused: not enough funds, or the key is disabled or expired; check both in the Higgsfield console',
    'the reference a.png could not be read (ENOENT)',
    'job J-1 may already have been bought: its Higgsfield API submission record is kept (queue/api/J-1.json). Check the Higgsfield console',
    'could not be priced, so it will not generate: could not reach the Higgsfield API (ECONNREFUSED)',
  ]
  for (const r of reasons) assert.doesNotMatch(plainReason(r), /E[A-Z]{4,}|HTTP|queue\/api|correlation|submission record/, r)
})
