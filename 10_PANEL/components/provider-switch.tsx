'use client'

import { useId, useOptimistic, useState, useTransition } from 'react'
import { AnimatePresence, motion } from 'motion/react'
import { switchProvider } from '@/app/provider-actions'
import { useProject } from '@/components/project-context'
import { EASE, SPRING_SNAPPY } from '@/components/ui/motion-tokens'
import { cn } from '@/lib/cn'
import type { Provider } from '@/lib/money'

const OPTIONS: readonly { value: Provider; label: string; means: string }[] = [
  { value: 'cli', label: 'CLI', means: 'The Higgsfield sign-in on this computer. Spends credits.' },
  { value: 'api', label: 'API', means: 'The API key on this computer. Spends US dollars.' },
]

const NO_KEY = 'No API key on this computer. Add it to 10_PANEL/.env.local and restart the panel.'

/**
 * CLI or API, beside the account in the sidebar.
 *
 * Two toggle buttons rather than a radio group: arrow keys in a radio group choose as they move,
 * and this choice decides what money is spent, so it takes a deliberate press. The unavailable
 * side stays focusable (aria-disabled) so its reason can be reached without a pointer.
 *
 * The same height open, collapsed and read-only, and its messages float over the page, so nothing
 * around it ever moves.
 */
export function ProviderSwitch({
  provider,
  canSwitch,
  keySet,
  collapsed,
}: {
  provider: Provider
  canSwitch: boolean
  keySet: boolean
  collapsed: boolean
}) {
  const project = useProject()
  const [shown, showAs] = useOptimistic(provider)
  const [pending, start] = useTransition()
  const [error, setError] = useState<string | null>(null)
  const [hovered, setHovered] = useState<Provider | null>(null)
  const id = useId()

  const current = OPTIONS.find((o) => o.value === shown) ?? OPTIONS[0]
  const text = collapsed ? 'text-[9px] tracking-tighter' : 'text-[12px]'
  const box = 'mb-1 flex h-8 items-center rounded-md border'

  if (!canSwitch) {
    return (
      <div className={cn(box, 'justify-center overflow-hidden border-transparent whitespace-nowrap text-muted', text)} title={current.means}>
        <span aria-hidden>{collapsed ? current.label : `Generating with ${current.label}`}</span>
        <span className="sr-only">Generating with {current.label}. {current.means}</span>
      </div>
    )
  }

  const unavailable = (v: Provider) => v === 'api' && !keySet && shown !== 'api'

  function choose(next: Provider) {
    if (pending || next === shown) return
    if (unavailable(next)) { setError(NO_KEY); return }
    setError(null)
    start(async () => {
      showAs(next)
      const r = await switchProvider(project.slug, next).catch((e: Error) => ({ ok: false, error: e.message }))
      if (!r.ok) setError(r.error ?? 'That did not work.')
    })
  }

  const tip = error ?? (hovered ? (unavailable(hovered) ? NO_KEY : OPTIONS.find((o) => o.value === hovered)!.means) : null)

  return (
    <div
      className="relative"
      onMouseLeave={() => { setHovered(null); setError(null) }}
      onBlur={(e) => { if (!e.currentTarget.contains(e.relatedTarget)) { setHovered(null); setError(null) } }}
      onKeyDown={(e) => { if (e.key === 'Escape') { setHovered(null); setError(null) } }}
    >
      <div role="group" aria-label="Generate with" aria-busy={pending} className={cn(box, 'border-edge-strong bg-white/[0.02]', collapsed ? 'gap-px p-px' : 'p-[3px]')}>
        {OPTIONS.map((o) => {
          const on = o.value === shown
          const off = unavailable(o.value)
          return (
            <button
              key={o.value}
              type="button"
              aria-pressed={on}
              aria-disabled={off || pending}
              aria-describedby={`${id}-${o.value}`}
              onClick={() => choose(o.value)}
              onMouseEnter={() => setHovered(o.value)}
              onFocus={() => setHovered(o.value)}
              className={cn(
                'focus-ring relative h-full min-w-0 flex-1 rounded-[5px] font-mono transition-colors duration-150',
                text,
                on ? 'text-ink' : off ? 'cursor-not-allowed text-faint opacity-60' : 'cursor-pointer text-muted hover:text-fg',
                pending && 'cursor-progress',
              )}
            >
              {on && (
                <motion.span
                  aria-hidden
                  layoutId={`provider-${id}`}
                  transition={SPRING_SNAPPY}
                  className={cn('absolute inset-0 rounded-[5px] bg-fg', pending && 'animate-pulse')}
                />
              )}
              <span className="relative">{o.label}</span>
            </button>
          )
        })}
      </div>
      {OPTIONS.map((o) => (
        <span key={o.value} id={`${id}-${o.value}`} className="sr-only">{unavailable(o.value) ? NO_KEY : o.means}</span>
      ))}
      <span role="status" className="sr-only">{pending ? `Switching to ${current.label}` : ''}</span>
      <span role="alert" className="sr-only">{error}</span>
      <AnimatePresence>
        {tip && (
          <motion.span
            aria-hidden
            initial={{ opacity: 0, y: 2 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: 2 }}
            transition={{ duration: 0.14, ease: EASE }}
            className={cn(
              'pointer-events-none absolute z-50 w-56 rounded-md border border-edge-strong bg-raise px-2.5 py-1.5 text-left text-xs',
              collapsed ? 'bottom-0 left-full ml-3' : 'bottom-full left-0 mb-2',
              error ? 'text-bad' : 'text-fg',
            )}
          >
            {tip}
          </motion.span>
        )}
      </AnimatePresence>
    </div>
  )
}
