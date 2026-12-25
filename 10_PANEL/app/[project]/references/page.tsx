import { listProjects, requireProject } from '@/lib/projects'
import { isBlocks } from '@/lib/structure'
import { apiLimitsNotice, providerConfig } from '@/lib/finalize'
import { getCatalog, getLibrary, getWorkerConfig, listStudioSessions, panelProvider } from '@/lib/store'
import { ReferenceLibrary } from './reference-library'
import { StudioLauncher } from './studio-launcher'

export const dynamic = 'force-dynamic'

export default async function ReferencesPage({ params }: PageProps<'/[project]/references'>) {
  const pr = await requireProject((await params).project)
  const [data, catalog, cfg, sessions] = await Promise.all([getLibrary(pr), getCatalog(pr), getWorkerConfig(), listStudioSessions(pr)])
  // Where a copy can go: every other film that runs on files (a Sequence / Block film keeps its library in the database).
  const otherProjects = (await listProjects()).filter((p) => p.slug !== pr.slug && !isBlocks(p)).map((p) => ({ slug: p.slug, name: p.name, code: p.code }))
  // The API has its own image models, so its own default and pinned list.
  const own = providerConfig(cfg, panelProvider())
  const studioCfg = {
    apiNotice: panelProvider() === 'api' ? apiLimitsNotice(cfg) : null,
    pinned: (own.pinnedModels as string[] | undefined) ?? [],
    aspectRatios: (cfg.aspectRatios as string[] | undefined) ?? ['1:1', '16:9', '9:16'],
    defaultImageModel: String(own.defaultImageModel ?? 'nano_banana_pro'),
  }
  return (
    <ReferenceLibrary
      data={data}
      catalog={catalog}
      otherProjects={otherProjects}
      // Keyed: it lands among the header's other controls, and an element made here
      // on the server is checked as a list child there.
      actions={<StudioLauncher key="studio" catalog={catalog} cfg={studioCfg} sessions={sessions} />}
    />
  )
}
