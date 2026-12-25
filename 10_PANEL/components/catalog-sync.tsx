'use client'

import { createContext, useContext } from 'react'
import { installCatalog, installProvider, type ModelCatalog } from '@/lib/models'
import type { Provider } from '@/lib/money'

const ShownProvider = createContext<Provider>('cli')

/**
 * The provider this page was drawn for. A form that spends sends it back
 * (providerMismatch in lib/job-requests.ts), so a page left open across a flip of
 * the switch is refused rather than surprising anyone.
 */
export const useShownProvider = () => useContext(ShownProvider)

/**
 * Installs the server's provider and newer model catalogue before anything below
 * renders (lib/catalog.ts). Done during render on purpose: it has to be in place
 * for this same pass, on the server's HTML render and in the browser alike, and
 * installing the same thing twice is a no-op.
 */
export function CatalogSync({ provider, catalog, children }: { provider: Provider; catalog: ModelCatalog | null; children: React.ReactNode }) {
  installProvider(provider)
  installCatalog(catalog)
  return <ShownProvider value={provider}>{children}</ShownProvider>
}
