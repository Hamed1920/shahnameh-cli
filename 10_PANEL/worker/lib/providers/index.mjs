/**
 * The two ways of generating, behind one interface:
 * { name, unit, ready, estimate, create, fetchById, findLanded, pending, settle, account }.
 * The name comes from a record's own `provider` stamp (providerOf in
 * ../provider-setting.mjs), never from the panel's switch. An unknown name is
 * refused, never defaulted: defaulting would spend from the wrong account.
 */
import { api } from './api.mjs'
import { cli } from './cli.mjs'

export function getProvider(name) {
  if (name === 'cli') return cli
  if (name === 'api') return api
  throw new Error(`unknown provider '${name}'`)
}
