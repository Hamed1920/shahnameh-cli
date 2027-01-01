import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

/** The real CLI reads its prompt from stdin when it is given none. An upscale has none (2027-01-01: every price timed out). */
test('the CLI is never left waiting on stdin', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fmfd-stdin-'))
  try {
    const cli = path.join(dir, 'cli.cjs')
    fs.writeFileSync(cli, "process.stdin.resume(); process.stdin.on('end', () => { process.stdout.write(JSON.stringify({ credits: 3.23 })) })")
    process.env.SHM_HIGGSFIELD_JS = cli
    const { hfJson } = await import('./lib/hf.mjs')
    const r = await hfJson(['generate', 'cost', 'bytedance_video_upscale'], { timeoutMs: 10_000 })
    assert.equal(r.code, 0, r.stderr)
    assert.equal(r.json.credits, 3.23)
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})
