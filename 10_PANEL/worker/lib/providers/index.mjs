/**
 * The two ways of generating, behind one interface:
 * { name, unit, ready, estimate, create, fetchById, findLanded, pending, settle, account }.
 * The name comes from a record's own `provider` stamp (providerOf in
 * ../provider-setting.mjs), never from the panel's switch. An unknown name is
 * refused, never defaulted: defaulting would spend from the wrong account.
 */
import { api } from './api.mjs'
import { cli } from './cli.mjs'
import { mediakit } from './mediakit.mjs'
import { providerOf } from '../provider-setting.mjs'

export function getProvider(name) {
  if (name === 'cli') return cli
  if (name === 'api') return api
  throw new Error(`unknown provider '${name}'`)
}

/**
 * Who does this very job. An upscale stamped 'api' goes to BytePlus, because Higgsfield's API has no
 * upscaler; it is still an API job, in dollars, under the API's limits, slots and ledger rows.
 */
export const providerForJob = (job) => (job?.upscale && providerOf(job) === 'api' ? mediakit : getProvider(providerOf(job)))
