#!/usr/bin/env node
/**
 * Add a generation job to the queue.
 *
 *   node worker/enqueue.mjs --project <slug> --target PRP-002 --prompt "..." [options]
 *
 * Options:
 *   --project  <slug>     the project's folder name under projects/            [required]
 *   --target   <id>       entity, short (PRP-002) or full (SHM-PRP-002-...)   [required]
 *   --prompt   <text>     the prompt                                          [required]
 *   --variant  <V01>      defaults to the entity's canonical variant
 *   --model    <name>     defaults to config.defaultImageModel (api: config.api.defaultImageModel)
 *   --provider cli|api    where it generates; default cli, whatever the panel's switch says
 *   --ref      <@token>   reference asset, repeatable (@CHR-001/V02)
 *   --param    k=v        extra CLI param, repeatable
 *
 * The worker allocates nothing here except the job id — entity numbers are
 * still owned by Ingest-Jobs.ps1, per INDEXING.md section 9.
 */
import { P, appendJsonl, findEntity, loadEntities } from './lib/project.mjs'
import { loadConfig } from './lib/config.mjs'
import { defaultImageModel, newJobId } from './lib/batch.mjs'
import { loadCatalog } from './lib/models.mjs'
import { modelProblem } from './lib/model-schema.mjs'
import { PROVIDERS } from './lib/provider-setting.mjs'

const cfg = loadConfig()

function parseArgs(argv) {
  const out = { refs: [], params: {} }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    const next = () => argv[++i]
    if (a === '--target') out.target = next()
    else if (a === '--prompt') out.prompt = next()
    else if (a === '--variant') out.variant = next()
    else if (a === '--model') out.model = next()
    else if (a === '--provider') out.provider = next() ?? ''
    else if (a === '--ref') out.refs.push(next())
    else if (a === '--param') {
      const [k, ...rest] = next().split('=')
      out.params[k] = rest.join('=')
    } else if (/^-+provider/i.test(a)) {
      // This chooses which account pays, so another spelling is never read as "cli".
      console.error(`Write --provider ${PROVIDERS.join(' or --provider ')}, not '${a}'.`)
      process.exit(2)
    }
  }
  return out
}

const args = parseArgs(process.argv.slice(2))
if (!args.target || !args.prompt) {
  console.error('Required: --target <entity-id> --prompt "<text>"')
  process.exit(2)
}

const provider = args.provider ?? 'cli'
if (!PROVIDERS.includes(provider)) {
  console.error(`--provider must be ${PROVIDERS.join(' or ')}, not '${provider}'.`)
  process.exit(2)
}
const model = args.model || defaultImageModel(cfg, provider)
// The CLI's models are checked by the worker as before; the API offers only some.
const why = provider === 'api' ? modelProblem(loadCatalog(provider), model) : null
if (why) {
  console.error(why)
  process.exit(2)
}

const entities = await loadEntities()
const entity = findEntity(entities, args.target)
if (!entity) {
  console.error(`Unknown entity '${args.target}'.`)
  console.error('Entities are never auto-created — register it first, then enqueue.')
  process.exit(2)
}

const jobId = newJobId()
const variant = args.variant || entity.canonical_variant || 'V01'

await appendJsonl(P.queue, {
  jobId,
  provider,
  parentJobId: null,
  attempt: 1,
  target: entity.id,
  variant,
  model,
  prompt: args.prompt,
  basePrompt: args.prompt,
  params: args.params,
  refs: args.refs,
  revisionNotes: [],
  enqueuedAt: new Date().toISOString(),
  enqueuedBy: process.env.USERNAME || 'cli',
})

console.log(`Queued ${jobId}`)
console.log(`  target  ${entity.id} ${variant}`)
console.log(`  model   ${model}`)
if (provider !== 'cli') console.log(`  via     the Higgsfield API`)
if (args.refs.length) console.log(`  refs    ${args.refs.join(', ')}`)
console.log('\nStart the worker to run it:  npm run worker')
