import path from 'node:path'
import { acquireFileLock, lockIsStale, readLock } from '../worker/lib/locks.mjs'
import { projectsDir } from './projects'

/**
 * One panel server per machine (CLAUDE.md): two would each run a worker
 * supervisor and serve stale pages on a second port. `.panel.lock` at the repo
 * root holds the server's pid, kept by the same lock code as the workers (a live
 * pid holds it across a sleep; only a dead one or one from before a reboot lets
 * go). Never committed: the .gitignore allowlist leaves it out.
 */
export const panelLockPath = () => path.join(projectsDir(), '.panel.lock')

/** Who holds the panel lock, if a live process does. */
export async function panelHolder(): Promise<{ pid: number; startedMs: number } | null> {
  const lock = await readLock(panelLockPath())
  return lock && !lockIsStale(lock) ? { pid: lock.pid, startedMs: lock.startedMs } : null
}

/** Take the panel lock for this server, or say which server already has it. */
export async function takePanelLock(): Promise<{ ok: true } | { ok: false; reason: string }> {
  if (await acquireFileLock(panelLockPath(), { note: 'panel' })) return { ok: true }
  const held = await panelHolder()
  return {
    ok: false,
    reason: `Another panel server is already running on this machine (pid ${held?.pid ?? 'unknown'}${held ? `, started ${new Date(held.startedMs).toLocaleString()}` : ''}). Only one runs at a time: use it at http://localhost:3000, or stop it first.`,
  }
}
