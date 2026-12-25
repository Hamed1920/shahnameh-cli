import path from 'node:path'
import { apiKeyPresent, refreshApiKey } from '../worker/lib/provider-setting.mjs'

/**
 * Whether this computer has an API key, reading .env.local again first: a key added or replaced
 * while the panel runs ("parsa API", scripts/api-setup.mjs) works without a restart. Server only.
 */
export function hasApiKey(): boolean {
  refreshApiKey(path.join(process.cwd(), '.env.local'))
  return apiKeyPresent()
}
