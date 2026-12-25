import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

/**
 * worker/config.json, for everything in the worker that needs it.
 *
 * SHM_CONFIG points at another file (a test that needs its own spend limits).
 * It is honoured only in a sandbox (SHM_HIGGSFIELD_JS set): no environment
 * variable may raise the ceilings of a worker that can spend real money.
 */
const HERE = path.dirname(fileURLToPath(import.meta.url))

export function configPath(env = process.env) {
  return env.SHM_CONFIG && env.SHM_HIGGSFIELD_JS ? path.resolve(env.SHM_CONFIG) : path.resolve(HERE, '..', 'config.json')
}

export function loadConfig(env = process.env) {
  return JSON.parse(fs.readFileSync(configPath(env), 'utf8').replace(/^\uFEFF/, ''))
}
