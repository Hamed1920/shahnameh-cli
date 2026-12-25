import fs from 'node:fs/promises'
import path from 'node:path'
import { cliProblem, hfJson } from '../worker/lib/hf.mjs'
// api.mjs itself, not providers/index.mjs: that also loads the CLI provider, which the panel never needs.
import { api } from '../worker/lib/providers/api.mjs'
import { parseLedger, spentInWindow } from '../worker/lib/spend.mjs'
import { hasApiKey } from './api-key.ts'
import { panelProvider } from './job-requests.ts'
import type { Provider } from './money'
import { listProjects } from './projects.ts'
import { apiBlockedReason } from './worker-guard.ts'

/**
 * What this machine spends from, in the mode its switch is in.
 *
 * CLI: which Higgsfield account the CLI is signed into and how many credits it has left. It comes
 * from `higgsfield account status`, which takes a second or so.
 *
 * API: whether the key in .env.local is accepted, and the dollars spent in the last day. The API
 * has no balance to ask for, so spend is added up from every project's ledger. Nothing made from
 * the key itself is ever returned.
 *
 * Every project on a machine spends from the same place, so it is shown in the sidebar of all of
 * them. The answer from outside is kept for a short while, per provider, and shared by every tab
 * that asks. A failure is kept for a few seconds only, so signing in (or adding a key) is noticed
 * soon without hammering the other end while it is down.
 */
export interface ApiSpend {
  spentUsd: number
  hours: number
  /** The dollar limits from worker/config.json. Until both are set, the API generates nothing. */
  limits: { perJobUsd: number | null; windowUsd: number | null; set: boolean }
}

export type Account =
  | { ok: true; provider: 'cli'; email: string; plan: string | null; credits: number | null }
  | ({ ok: true; provider: 'api'; label: string } & ApiSpend)
  | { ok: false; provider: Provider; reason: string }

/** The part that has to be asked for; the API's spend is read from disk every time. */
type Asked =
  | { ok: true; provider: 'cli'; email: string; plan: string | null; credits: number | null }
  | { ok: true; provider: 'api'; label: string }
  | { ok: false; provider: Provider; reason: string }

const GOOD_MS = 45_000
const BAD_MS = 8_000

const slot = () => ({ cached: null as { at: number; value: Asked } | null, inflight: null as Promise<Asked> | null })
const slots: Record<Provider, ReturnType<typeof slot>> = { cli: slot(), api: slot() }

async function askCli(): Promise<Asked> {
  const r = await hfJson(['account', 'status'], { timeoutMs: 20_000 })
  const j = r.json as { email?: unknown; credits?: unknown; subscription_plan_type?: unknown } | null
  if (r.code === 0 && j && typeof j.email === 'string') {
    return {
      ok: true,
      provider: 'cli',
      email: j.email,
      plan: typeof j.subscription_plan_type === 'string' ? j.subscription_plan_type : null,
      credits: typeof j.credits === 'number' ? j.credits : null,
    }
  }
  return { ok: false, provider: 'cli', reason: cliProblem(r.stderr || r.stdout) }
}

async function askApi(): Promise<Asked> {
  const blocked = apiBlockedReason()
  if (blocked) return { ok: false, provider: 'api', reason: blocked }
  hasApiKey() // picks up a key added since the panel started
  const a = (await api.account()) as { ok: boolean; label?: string; reason?: string }
  return a.ok
    ? { ok: true, provider: 'api', label: a.label ?? 'API key' }
    : { ok: false, provider: 'api', reason: String(a.reason ?? 'the Higgsfield API did not answer') }
}

async function asked(provider: Provider): Promise<Asked> {
  const s = slots[provider]
  if (s.cached && Date.now() - s.cached.at < (s.cached.value.ok ? GOOD_MS : BAD_MS)) return s.cached.value
  s.inflight ??= (provider === 'api' ? askApi() : askCli())
    .catch((e: Error): Asked => ({ ok: false, provider, reason: String(e?.message ?? e).slice(0, 200) }))
    .then((value) => {
      s.cached = { at: Date.now(), value }
      return value
    })
    .finally(() => { s.inflight = null })
  return s.inflight
}

const limit = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : null)

/**
 * Dollars spent through the API in the rolling window, across every project and every machine
 * (one key, one balance). spentWithin in worker/lib/project.mjs does this for the workers; that
 * module reads SHM_ROOT as it loads, so the panel adds up the same rows itself (as lib/picker.ts does).
 */
export async function apiSpend(now = Date.now()): Promise<ApiSpend> {
  const cfg = await fs.readFile(path.join(process.cwd(), 'worker', 'config.json'), 'utf8')
    .then((t) => JSON.parse(t) as { costWindowHours?: unknown; api?: { perJobCostCeilingUsd?: unknown; costCeilingUsd?: unknown } })
    .catch(() => null)
  const hours = Number(cfg?.costWindowHours) || 24
  const perJobUsd = limit(cfg?.api?.perJobCostCeilingUsd)
  const windowUsd = limit(cfg?.api?.costCeilingUsd)
  const rows: Record<string, string>[] = []
  for (const pr of await listProjects()) {
    rows.push(...parseLedger(await fs.readFile(pr.P.ledger, 'utf8').catch(() => '')).rows)
  }
  return {
    spentUsd: spentInWindow(rows, hours, now, null, 'api'),
    hours,
    limits: { perJobUsd, windowUsd, set: perJobUsd !== null && windowUsd !== null },
  }
}

export async function getAccount(provider: Provider = panelProvider()): Promise<Account> {
  const a = await asked(provider)
  return a.ok && a.provider === 'api' ? { ...a, ...(await apiSpend()) } : (a as Account)
}
