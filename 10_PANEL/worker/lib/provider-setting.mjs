import fs from 'node:fs'
import path from 'node:path'
import { parseEnv } from 'node:util'
import { fileURLToPath } from 'node:url'

/**
 * How this machine generates: through the Higgsfield CLI's signed-in account
 * ('cli', plan credits) or the API key in .env.local ('api', US dollars).
 *
 * The setting is machine-wide, a dot-file beside the projects like
 * .workers-paused, and never committed. It only decides what the PANEL stamps on
 * the records it writes. The worker follows a record's own `provider`, never this
 * file, so a batch priced in credits can never run in dollars and flipping the
 * switch changes nothing already priced, queued or running.
 */
export const PROVIDERS = ['cli', 'api']

const HERE = path.dirname(fileURLToPath(import.meta.url))
const projectsRoot = () => (process.env.SHM_PROJECTS
  ? path.resolve(process.env.SHM_PROJECTS)
  : path.resolve(/*turbopackIgnore: true*/ HERE, '..', '..', '..'))

export const providerFile = (dir = projectsRoot()) => path.join(dir, '.provider.json')

/** The provider a record belongs to. No stamp means it predates the switch: the CLI. Anything else is null, never guessed. */
export function providerOf(record) {
  const p = record?.provider
  if (p === undefined || p === null || p === '') return 'cli'
  return PROVIDERS.includes(p) ? p : null
}

/** The switch as it stands. Missing or unreadable means the CLI. */
export function currentProvider(dir) {
  try {
    const v = JSON.parse(fs.readFileSync(/*turbopackIgnore: true*/ providerFile(dir), 'utf8'))?.provider
    return PROVIDERS.includes(v) ? v : 'cli'
  } catch { return 'cli' }
}

export function setProvider(provider, dir) {
  if (!PROVIDERS.includes(provider)) throw new Error(`unknown provider '${provider}'`)
  const file = providerFile(dir)
  const tmp = `${file}.${process.pid}.tmp`
  fs.writeFileSync(tmp, JSON.stringify({ provider, at: new Date().toISOString() }) + '\n')
  fs.renameSync(tmp, file)
}

/**
 * Read the key again from .env.local. Workers outlive the panel that started them, so one started
 * before a key was added or replaced still has the old environment. Only the keys are taken:
 * Higgsfield's two when the file has both, and BytePlus's (the upscaler of API mode) by itself. Never in a sandbox: a test must not hold the real key.
 */
export function refreshApiKey(file = path.join(/*turbopackIgnore: true*/ HERE, '..', '..', '.env.local'), env = process.env) {
  if (env.SHM_HIGGSFIELD_JS) return
  let text
  try { text = fs.readFileSync(file, 'utf8') } catch { return }
  const found = parseEnv(text)
  if (upscaleKeyPresent(found)) env.BYTEPLUS_MEDIAKIT_API_KEY = found.BYTEPLUS_MEDIAKIT_API_KEY
  if (!apiKeyPresent(found)) return
  env.HF_API_KEY = found.HF_API_KEY
  env.HF_API_SECRET = found.HF_API_SECRET
}

/** The API key as the Authorization header value, or null when it is not set. Server and worker only. */
export function apiAuthorization(env = process.env) {
  const id = String(env.HF_API_KEY ?? '').trim()
  const secret = String(env.HF_API_SECRET ?? '').trim()
  return id && secret ? `Key ${id}:${secret}` : null
}
export const apiKeyPresent = (env = process.env) => apiAuthorization(env) !== null

/** The BytePlus AI MediaKit key, which the Upscale button uses in API mode; '' when it is not set. */
export const upscaleKey = (env = process.env) => String(env.BYTEPLUS_MEDIAKIT_API_KEY ?? '').trim()
export const upscaleKeyPresent = (env = process.env) => upscaleKey(env) !== ''
