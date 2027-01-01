import type { Project } from './projects'
import { getEpisodes, getKnownShots, getQueue, getShotMoves } from './store'

/** The plans an uploaded video can be a take of, by episode (the "Upload a video" dialog on Review). */
export interface UploadPlans { episode: string; title: string; shots: { id: string; label: string }[] }

export async function getUploadPlans(pr: Project): Promise<UploadPlans[]> {
  const [shots, queue, moves, episodes] = await Promise.all([getKnownShots(pr), getQueue(pr), getShotMoves(pr), getEpisodes(pr)])
  const now = (id: string) => moves.shot[id] ?? id
  const labels = new Map<string, string>()
  for (const q of queue as { target?: string; label?: string | null }[]) if (q.target && q.label) labels.set(now(q.target), q.label)
  const live = [...new Set(shots.map(now))].filter((id) => /-SC\d{3}-SH\d{4}$/.test(id)).sort()
  // The last entry of getEpisodes is the next one, which does not exist yet.
  return episodes.slice(0, -1).map((e) => ({
    episode: e.id,
    title: e.title,
    shots: live.filter((id) => id.startsWith(`${pr.code}-${e.id}-`)).map((id) => {
      const scene = id.match(/-(SC\d{3}-SH\d{4})$/)![1].replace(/-SH0010$/, '')
      return { id, label: labels.has(id) ? `${labels.get(id)} · ${scene}` : scene }
    }),
  }))
}
