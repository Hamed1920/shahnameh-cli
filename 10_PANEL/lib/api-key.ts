import path from 'node:path'
import { apiKeyPresent, refreshApiKey, upscaleKeyPresent } from '../worker/lib/provider-setting.mjs'

/**
 * Whether this computer has an API key, reading .env.local again first: a key added or replaced
 * while the panel runs ("parsa API", scripts/api-setup.mjs) works without a restart. Server only.
 */
export function hasApiKey(): boolean {
  refreshApiKey(path.join(process.cwd(), '.env.local'))
  return apiKeyPresent()
}

/** Whether this computer has the BytePlus key the Upscale button needs in API mode, read the same way. */
export function hasUpscaleKey(): boolean {
  refreshApiKey(path.join(process.cwd(), '.env.local'))
  return upscaleKeyPresent()
}
