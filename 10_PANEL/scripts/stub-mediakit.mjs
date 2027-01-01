/**
 * A fake BytePlus AI MediaKit on this computer, for tests and sandboxes: point SHM_BYTEPLUS_API_BASE at it.
 * It answers like the documented upload, enhance-video and task calls, and charges nothing.
 *
 *   node scripts/stub-mediakit.mjs <result.mp4> [port]
 */
import fs from 'node:fs'
import http from 'node:http'
import { pathToFileURL } from 'node:url'

export async function startStubMediakit({ port = 0, key = 'mk-test-key', output = Buffer.from('a larger video'), polls = 1 } = {}) {
  const calls = []
  const tasks = new Map()
  const uploads = new Map()
  /** Set by a test: (call) => 'drop' (accept, then lose the answer), a status number, or nothing. */
  const stub = { calls, tasks, uploads, trouble: null }
  const server = http.createServer(async (req, res) => {
    const chunks = []
    for await (const c of req) chunks.push(c)
    const bytes = Buffer.concat(chunks)
    const route = req.url.split('?')[0]
    const call = { method: req.method, path: route, headers: req.headers, size: bytes.length, body: /json/.test(req.headers['content-type'] ?? '') ? JSON.parse(bytes) : null }
    calls.push(call)
    const json = (status, body) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)) }
    const error = (status, code, message) => json(status, { success: false, task_id: '', error: { code, message, type: 'BadRequest' } })
    if (route.startsWith('/put/')) { uploads.set(route.slice(5), bytes); return json(200, {}) }
    if (route.startsWith('/files/')) { res.writeHead(200, { 'Content-Type': 'video/mp4' }); return res.end(output) }
    if (req.headers.authorization !== `Bearer ${key}`) return error(401, 'AuthenticationError', `bad key ${req.headers.authorization}`)
    const trouble = stub.trouble?.(call)
    if (typeof trouble === 'number') return error(trouble, 'Trouble', 'made up by the test')
    if (route === '/api/v1/tools-sync/request-media-upload-url') {
      const id = `up${uploads.size + 1}-${calls.length}`
      return json(200, { success: true, result: { file_id: `mediakit://${id}`, method: 'PUT', upload_headers: [{ key: 'X-Signed', value: 'yes' }], upload_url: `${stub.url}/put/${id}` } })
    }
    if (route === '/api/v1/tools/enhance-video') {
      const b = call.body
      if (!uploads.has(String(b.video_url).replace('mediakit://', ''))) return error(400, 'InvalidParameter', 'video_url was never uploaded')
      if (b.resolution && b.resolution_limit) return error(400, 'InvalidParameter', 'resolution and resolution_limit exclude each other')
      // The same client_token is the same task.
      let task = [...tasks.values()].find((t) => t.token === b.client_token)
      if (!task) {
        task = { id: `amk-tool-enhance-video-${tasks.size + 1}`, token: b.client_token, body: b, left: polls }
        tasks.set(task.id, task)
      }
      if (trouble === 'drop') return req.socket.destroy()
      return json(200, { success: true, task_id: task.id })
    }
    const task = tasks.get(route.replace('/api/v1/tasks/', ''))
    if (!task) return error(404, 'TaskNotFound', 'no such task')
    if (task.left-- > 0) return json(200, { success: true, task_id: task.id, status: 'running' })
    if (task.fails) return json(200, { success: false, task_id: task.id, status: 'failed', error: { code: 'ProcessingFailed', message: task.fails } })
    return json(200, { success: true, task_id: task.id, status: 'completed', result: { video_url: `${stub.url}/files/out.mp4`, duration: 5, resolution: '4k', fps: 24 } })
  })
  await new Promise((r) => server.listen(port, '127.0.0.1', r))
  stub.url = `http://127.0.0.1:${server.address().port}`
  stub.close = () => new Promise((r) => { server.close(r); server.closeAllConnections() })
  return stub
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const s = await startStubMediakit({ port: Number(process.argv[3] ?? 0), output: fs.readFileSync(process.argv[2]) })
  console.log(s.url)
}
