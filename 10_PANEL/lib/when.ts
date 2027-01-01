/** "just now", "5 min ago", "3 h ago", then the date. */
export function ago(at: string | number, now = Date.now()): string {
  const t = typeof at === 'number' ? at : Date.parse(at)
  const s = Math.max(0, (now - t) / 1000)
  if (s < 60) return 'just now'
  if (s < 3600) return `${Math.floor(s / 60)} min ago`
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`
  return new Date(t).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' })
}

/** The clock time and how long ago: "14:32 · 5 min ago"; "14:32 · 28 Dec" once a day has passed. */
export function stamp(at: string | number, now = Date.now()): string {
  const clock = new Date(at).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })
  return `${clock} · ${ago(at, now)}`
}
