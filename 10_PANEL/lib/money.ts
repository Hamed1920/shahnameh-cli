/**
 * worker/lib/money.mjs with types, for the panel. The rules live there so the
 * worker and the panel cannot disagree. It is pure, so client components may
 * import this file.
 */
import * as money from '../worker/lib/money.mjs'

export type Provider = 'cli' | 'api'
export type Unit = 'credits' | 'usd'
export interface Amount { unit: Unit; value: number }

export const unitOf = money.unitOf as (provider?: string | null) => Unit
/** The Amount a sidecar, price event, total or ledger row carries; null when unpriced. */
export const amountOf = money.amountOf as (record: object | null | undefined) => Amount | null
export const sumAmounts = money.sumAmounts as (amounts: readonly (Amount | null | undefined)[]) => Record<Unit, number>
export const sameAmount = money.sameAmount as (a: Amount | null | undefined, b: Amount | null | undefined) => boolean
export const formatAmount = money.formatAmount as (a: Amount | null | undefined) => string
export const roundUsd = money.roundUsd as (n: number) => number
