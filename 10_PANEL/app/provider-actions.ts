'use server'

import { revalidatePath } from 'next/cache'
import { gate } from '@/lib/actor'
import { freshCatalog } from '@/lib/catalog'
import { projectsDir } from '@/lib/projects'
import { PROVIDERS, apiKeyPresent, setProvider } from '@/worker/lib/provider-setting.mjs'

/**
 * Flip how this machine generates: the CLI's credits or the API's dollars.
 *
 * It only decides what the panel stamps on what it writes from now on. Anything already priced,
 * queued or running keeps its own provider. The owner's alone, like stopping the workers, and
 * checked here because a Server Action is a public POST endpoint.
 */
export async function switchProvider(project: string, provider: string): Promise<{ ok: boolean; error?: string }> {
  const g = await gate(project, 'workers.control')
  if (!g.ok) return { ok: false, error: g.error }
  if (!PROVIDERS.includes(provider)) return { ok: false, error: 'Choose CLI or API.' }
  if (provider === 'api' && !apiKeyPresent()) {
    return { ok: false, error: 'No API key on this computer. Add HF_API_KEY and HF_API_SECRET to 10_PANEL/.env.local, then restart the panel.' }
  }
  try {
    setProvider(provider, projectsDir())
  } catch (e) {
    return { ok: false, error: `Could not switch: ${(e as Error).message}` }
  }
  // Server code asks the new catalogue straight away, and every film's pages are drawn again.
  freshCatalog()
  revalidatePath('/', 'layout')
  return { ok: true }
}
