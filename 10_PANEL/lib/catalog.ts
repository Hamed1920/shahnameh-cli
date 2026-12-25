import { loadCatalog } from '../worker/lib/models.mjs'
import { panelProvider } from './job-requests.ts'
import { bundledFetchedAt, installCatalog, installProvider, type ModelCatalog } from './models.ts'

/**
 * The model catalogue as the worker last wrote it, read on the server.
 *
 * A production build carries the copy it was built with (lib/models.ts), and
 * the worker refreshes the file daily. This re-reads it when it changes
 * (loadCatalog is memoised by mtime), installs it for server code, and returns
 * it when it differs from the build's copy so the layout can pass it on to the
 * browser. Null when the build's copy is current: nothing extra to send.
 *
 * It also installs the machine's CLI / API switch, so server code asks the same
 * catalogue the page will. Both are installed, since a job's kind and name may
 * come from either; only the one in use is sent on.
 */
export function freshCatalog(): ModelCatalog | null {
  const provider = panelProvider()
  installProvider(provider)
  installCatalog(loadCatalog('cli') as ModelCatalog | null)
  installCatalog(loadCatalog('api') as ModelCatalog | null)
  const disk = loadCatalog(provider) as ModelCatalog | null
  return disk?.models && disk.fetchedAt !== bundledFetchedAt(provider) ? disk : null
}
