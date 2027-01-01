import { randomUUID } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'

const REQUEST_ID_RX = /^[A-Za-z0-9_-]{1,128}$/
const JOB_ID_RX = /^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,127}$/

/**
 * The durable record of one paid submission, queue/api/<jobId>.json: on disk before anything is sent,
 * so a crash or a lost answer never buys the same job twice. Shared by the two services that are paid
 * in dollars (api.mjs, mediakit.mjs). `clean(record)` takes a key out of what a server said.
 */
export function submissionRecords(clean = (record) => record) {
  // Loaded on first use: project.mjs needs a project, and ready() and estimate() do not.
  const project = () => import('../project.mjs')

  async function recordFile(jobId) {
    if (!JOB_ID_RX.test(String(jobId ?? ''))) throw new Error(`not a job id: ${jobId}`)
    const { P } = await project()
    return path.join(P.queueDir, 'api', `${jobId}.json`)
  }

  /**
   * The record, null when there is none. A file that is there but unreadable is
   * { state: 'damaged' }: it means a request may have been sent, so it must
   * never be taken for "nothing yet".
   */
  async function pending(jobId) {
    const file = await recordFile(jobId)
    try {
      const r = JSON.parse(await fs.readFile(file, 'utf8'))
      const sound = typeof r?.key === 'string' && typeof r.endpoint === 'string' && r.body && typeof r.body === 'object'
        && (r.state === 'submitting' || (r.state === 'accepted' && REQUEST_ID_RX.test(r.requestId ?? '')))
      return sound ? r : { jobId, state: 'damaged' }
    } catch (e) {
      return e.code === 'ENOENT' ? null : { jobId, state: 'damaged' }
    }
  }

  /** `exclusive`: create only if there is no record yet; false when there is one. */
  async function writeRecord(record, { exclusive = false } = {}) {
    const { replaceFile } = await project()
    const file = await recordFile(record.jobId)
    await fs.mkdir(path.dirname(file), { recursive: true })
    const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`
    // The body is stored as sent, untouched: a replay must match it exactly. The key is never in it.
    const text = JSON.stringify(clean(record), null, 2) + '\n'
    const handle = await fs.open(tmp, 'w')
    try {
      await handle.writeFile(text, 'utf8')
      await handle.sync() // on disk before anything is bought
    } finally {
      await handle.close()
    }
    if (!exclusive) {
      await replaceFile(tmp, file)
      return true
    }
    try {
      try {
        await fs.link(tmp, file) // whole or not at all, and never over another
      } catch (e) {
        if (e.code === 'EEXIST') throw e
        // A disk without hard links.
        await fs.writeFile(file, text, { flag: 'wx', flush: true })
      }
      return true
    } catch (e) {
      if (e.code === 'EEXIST') return false
      throw e
    } finally {
      await fs.rm(tmp, { force: true }).catch(() => {})
    }
  }

  async function settle(jobId) {
    await fs.rm(await recordFile(jobId), { force: true })
  }

  return { recordFile, pending, writeRecord, settle }
}
