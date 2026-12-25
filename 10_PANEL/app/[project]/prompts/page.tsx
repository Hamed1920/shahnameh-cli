import { WorkerControls } from '@/components/worker-controls'
import { PageHeader } from '@/components/ui/text'
import {
  getBatches, getCatalog, getEpisodes, getGeneratingJobId, getKnownShots, getPromptLibrary, getRecentRefs, getWorkerConfig,
  getWorkerState, getWorkerStatus, panelProvider,
} from '@/lib/store'
import { apiLimitsNotice, providerConfig } from '@/lib/finalize'
import { clampDuration } from '@/lib/models'
import { requireProject } from '@/lib/projects'
import { isBlocks } from '@/lib/structure'
import type { BatchDefaults } from '@/lib/types'
import { Batches } from './batches'
import { ModelListStatus } from './model-list-status'
import { PromptIntake, type IntakeConfig } from './prompt-intake'
import { PromptLibrary } from './prompt-library'

export const dynamic = 'force-dynamic'

/**
 * Prompts in, priced batches out. The page parses in the browser, the worker
 * checks and prices, and nothing spends until the batch is approved here.
 * Below the batches, every prompt already queued, ready to start again.
 */
export default async function PromptsPage({ params }: PageProps<'/[project]/prompts'>) {
  const pr = await requireProject((await params).project)
  const [catalog, batches, worker, cfg, knownShots, state, library, recentRefs, episodes] = await Promise.all([
    getCatalog(pr), getBatches(pr), getWorkerStatus(pr), getWorkerConfig(), getKnownShots(pr), getWorkerState(pr), getPromptLibrary(pr), getRecentRefs(pr),
    getEpisodes(pr),
  ])
  const generating = await getGeneratingJobId(pr, new Set((state?.processedJobs ?? []) as string[]))

  // The API has its own models, so its own default and pinned list.
  const provider = panelProvider()
  const own = providerConfig(cfg, provider)
  const pinned = (own.pinnedModels as string[] | undefined) ?? []
  const defaultModel = String(own.defaultVideoModel ?? own.defaultImageModel ?? '')
  const limits = provider === 'api' || batches.some((b) => b.provider === 'api' && !['queued', 'discarded', 'rejected'].includes(b.status))
    ? apiLimitsNotice(cfg)
    : null
  const defaults: BatchDefaults = {
    model: defaultModel,
    aspect_ratio: '16:9',
    // 15 s where the model allows it, else the nearest length it does.
    duration: clampDuration(defaultModel, Number(cfg.videoDuration ?? 15), (cfg.videoDurations as number[]) ?? [5, 10, 15]) ?? Number(cfg.videoDuration ?? 15),
    stage: 'draft',
    generate_audio: cfg.videoSound !== false,
  }
  const intakeCfg: IntakeConfig = {
    code: pr.code,
    blocks: isBlocks(pr),
    pinned,
    defaultImageModel: String(own.defaultImageModel ?? 'nano_banana_pro'),
    aspectRatios: (cfg.aspectRatios as string[]) ?? ['16:9', '9:16', '1:1'],
    videoDurations: (cfg.videoDurations as number[]) ?? [5, 10, 15],
    videoDraftResolution: String(cfg.videoDraftResolution ?? '480p'),
    videoFinalResolution: String(cfg.videoFinalResolution ?? '1080p'),
    defaults,
    apiNotice: provider === 'api' ? limits : null,
  }

  return (
    <div className="space-y-16">
      <div className="space-y-3">
        <PageHeader title="Prompts" eyebrow="Generation" meta={<WorkerControls status={worker} generating={generating} compact />}>
          Paste prompts or drop a document, say which episode the footage belongs to, check where each result is
          filed and what it references, and send the batch. The worker checks every row and prices it; you approve
          the total before anything generates. New scenes and new entities get their number when you approve.
        </PageHeader>
        <ModelListStatus />
        {limits && <p role="status" className="border-l-2 border-bad pl-3 text-[13px] leading-relaxed text-muted">{limits}</p>}
      </div>

      <PromptIntake catalog={catalog} cfg={intakeCfg} knownShots={knownShots} recentRefs={recentRefs} episodes={episodes} />
      <Batches batches={batches} worker={worker} />
      <PromptLibrary items={library} catalog={catalog} cfg={intakeCfg} batches={batches} />
    </div>
  )
}
