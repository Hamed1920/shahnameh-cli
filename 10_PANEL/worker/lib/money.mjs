/**
 * Credits (CLI) and US dollars (API) are never added together, compared or
 * shown as each other. Every price record carries at most one of them: `credits`
 * (or costCredits / total) for the CLI, `usd` (or costUsd / totalUsd) for the API.
 * An Amount is { unit: 'credits' | 'usd', value: number }. Pure.
 */
export const unitOf = (provider) => (provider === 'api' ? 'usd' : 'credits')

const num = (v) => {
  if (v === null || v === undefined || v === '') return null
  const n = Number(v)
  return Number.isFinite(n) ? n : null
}

/** Dollars are kept to a hundredth of a cent, so sums do not drift. */
export const roundUsd = (n) => Math.round((n + Number.EPSILON) * 10_000) / 10_000

/** The Amount a record carries (sidecar, price event, total, ledger row), or null when unpriced. */
export function amountOf(record) {
  if (!record) return null
  for (const k of ['usd', 'costUsd', 'totalUsd', 'cost_usd']) {
    const v = num(record[k])
    if (v !== null) return { unit: 'usd', value: v }
  }
  if (record.provider === 'api') return null // an API record with no dollar figure is unpriced, never credits
  for (const k of ['credits', 'costCredits', 'total', 'cost']) {
    const v = num(record[k])
    if (v !== null) return { unit: 'credits', value: v }
  }
  return null
}

/** Sum Amounts by unit. */
export function sumAmounts(amounts) {
  const out = { credits: 0, usd: 0 }
  for (const a of amounts) if (a) out[a.unit] += a.value
  out.usd = roundUsd(out.usd)
  return out
}

/** Has the price moved since it was shown? Half a credit or half a cent is noise. */
export function sameAmount(a, b) {
  if (!a || !b || a.unit !== b.unit) return false
  return Math.abs(a.value - b.value) <= (a.unit === 'usd' ? 0.005 : 0.5)
}

/** "45 credits", "$1.20"; under a dollar keeps a third decimal when it matters ("$0.094"). */
export function formatAmount(a) {
  if (!a) return ''
  if (a.unit === 'credits') return `${a.value.toLocaleString('en-US')} credit${a.value === 1 ? '' : 's'}`
  const fine = a.value !== 0 && a.value < 1 && Math.abs(a.value * 100 - Math.round(a.value * 100)) > 1e-6
  return `$${a.value.toLocaleString('en-US', { minimumFractionDigits: fine ? 3 : 2, maximumFractionDigits: fine ? 3 : 2 })}`
}
