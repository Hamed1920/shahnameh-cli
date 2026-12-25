import { parseCsv } from './csv.mjs'
import { roundUsd } from './money.mjs'

/**
 * Credits (CLI) or US dollars (API) spent on generations in the last `hours`, from JOB_LEDGER.csv rows.
 * The spend ceiling is a rolling window over this, not state.spentCredits: that
 * is a lifetime total, and with a worker that never stops it only ever grows, so
 * a ceiling on it eventually holds every job for good.
 *
 * Every project spends from the same Higgsfield account, so callers pass the
 * rows of every project's ledger, not just their own. Pure.
 *
 * One call answers for one provider, in its unit: a row with no `provider`
 * predates the API and is the CLI's. Credits and dollars are never added.
 *
 * Counted: GENERATED, and the two outcomes Higgsfield may still have charged for --
 * NO_RESULT (the job came back without a file: failed, filtered) and TIMED_OUT
 * (the worker gave up waiting). Guessing high only holds a job a little early;
 * guessing low could pass the ceiling. FAILED (the CLI refused the job) is not.
 */
export const CHARGED_STATES = new Set(['GENERATED', 'NO_RESULT', 'TIMED_OUT'])

/** The ledger's trailing columns that came with the API, after `machine`. */
export const LEDGER_COLUMNS = ['provider', 'cost_usd']

/**
 * What a ledger row says about money. A CLI row has `cost` in credits and no
 * dollars; an API row has `cost_usd` and an empty `cost`, so nothing that only
 * knows credits can ever add dollars to them. An unpriced job (null) is blank; a
 * price that is not a number throws, since a NaN in the ledger counts as nothing
 * spent.
 *
 * @param {'cli' | 'api'} provider
 * @param {{ unit: 'credits' | 'usd', value: number } | null | undefined} amount
 */
export function ledgerRow(provider, amount) {
  if (provider !== 'cli' && provider !== 'api') throw new Error(`unknown provider '${provider}'`)
  const api = provider === 'api'
  if (amount && amount.unit !== (api ? 'usd' : 'credits')) throw new Error(`a ${provider} ledger row cannot be priced in ${amount.unit}`)
  if (amount && !Number.isFinite(amount.value)) throw new Error(`a ledger row cannot be priced at ${amount.value}`)
  return {
    cost: api ? '' : String(amount?.value ?? ''),
    provider,
    cost_usd: api && amount ? String(roundUsd(amount.value)) : '',
  }
}

const HEADER_LINE = /^\uFEFF?"?job_id"?,/

/**
 * JOB_LEDGER.csv as { header, rows }, also after git's union merge of two
 * machines' copies. When one side gained columns, union keeps BOTH header lines,
 * and often both copies of the old rows. Read plainly, the first header wins: if
 * it is the old one, API rows lose `provider` and `cost_usd` and their dollars
 * vanish from the ceiling; and every doubled row is counted twice. So the widest
 * header reads every row (columns are only ever added at the end) and, only in a
 * file that shows such a merge, a repeated row counts once.
 *
 * @param {string} text
 * @returns {{ header: string[], rows: Record<string, string>[] }}
 */
export function parseLedger(text) {
  const lines = String(text).split('\n')
  const headers = lines.filter((l) => HEADER_LINE.test(l))
  if (headers.length < 2) return parseCsv(text)
  const columns = (line) => parseCsv(line).header.length
  const widest = headers.reduce((a, b) => (columns(b) > columns(a) ? b : a))
  const { header, rows } = parseCsv([widest, ...lines.filter((l) => !HEADER_LINE.test(l))].join('\n'))
  const unique = new Map(rows.map((r) => [JSON.stringify(header.map((h) => r[h])), r]))
  return { header, rows: [...unique.values()] }
}

/**
 * @param {Record<string, string>[]} rows
 * @param {number} hours
 * @param {number} [now]
 * @param {string | null} [machine] ignored for the API: one key, used on several machines, spends one balance
 * @param {'cli' | 'api'} [provider]
 */
export function spentInWindow(rows, hours, now = Date.now(), machine = null, provider = 'cli') {
  const api = provider === 'api'
  const since = now - hours * 3600_000
  let total = 0
  for (const r of rows) {
    if (!CHARGED_STATES.has(r.state)) continue
    if ((r.provider || 'cli') !== provider) continue
    // Each machine spends from its own Higgsfield account, so with `machine` given
    // only its rows count. A row with no machine predates that and counts for all.
    if (!api && machine && r.machine && r.machine !== machine) continue
    const cost = parseFloat(api ? r.cost_usd : r.cost)
    const at = Date.parse(r.ingested)
    if (Number.isFinite(cost) && Number.isFinite(at) && at >= since) total += cost
  }
  return api ? roundUsd(total) : total
}
