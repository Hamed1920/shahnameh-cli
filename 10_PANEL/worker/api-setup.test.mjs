import { after, before, test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { parseEnv } from 'node:util'
import { askForKey, readKey, withKey, withLimits } from '../scripts/api-setup.mjs'
import { currentProvider } from './lib/provider-setting.mjs'

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'fmfd-key-'))
const envFile = path.join(TMP, '.env.local')
const saved = {}
before(() => {
  for (const k of ['SHM_PROJECTS', 'HF_API_KEY', 'HF_API_SECRET']) saved[k] = process.env[k]
  process.env.SHM_PROJECTS = TMP
  delete process.env.HF_API_KEY
  delete process.env.HF_API_SECRET
})
after(() => {
  for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v
  fs.rmSync(TMP, { recursive: true, force: true })
})

test('a key is read however it was copied', () => {
  const want = { id: 'ab-1', secret: 'cd_2' }
  assert.deepEqual(readKey(' ab-1 ', 'cd_2\n'), want)
  assert.deepEqual(readKey('HF_API_KEY="ab-1"', "HF_API_SECRET='cd_2'"), want)
  assert.deepEqual(readKey('ab-1:cd_2', ''), want)
  assert.deepEqual(readKey('', 'HF_API_KEY=ab-1\r\nHF_API_SECRET=cd_2'), want)
  assert.match(readKey('ab-1', '').error, /Both parts/)
  for (const bad of ['a b', 'a#b', 'a$b', 'a"b', 'a\nSHM_AUTH=off']) assert.match(readKey('ab-1', bad).error, /characters/)
})

test('only the two lines change in .env.local', () => {
  const key = { id: 'n1', secret: 'n2' }
  assert.equal(withKey('', key), 'HF_API_KEY=n1\nHF_API_SECRET=n2\n')
  const out = withKey('\uFEFFHF_API_KEY=old\r\n# mine\r\nSHM_AUTH=on\r\nHF_API_SECRET=\r\nHF_API_KEY=older\r\n', key)
  assert.equal(out, 'HF_API_KEY=n1\r\n# mine\r\nSHM_AUTH=on\r\nHF_API_SECRET=n2\r\n')
})

test('limits change two numbers in config.json and nothing else', () => {
  const text = fs.readFileSync(new URL('./config.json', import.meta.url), 'utf8')
  const out = withLimits(text, 7.5, 60)
  const [a, b] = [JSON.parse(text), JSON.parse(out)]
  assert.deepEqual([b.api.perJobCostCeilingUsd, b.api.costCeilingUsd], [7.5, 60])
  Object.assign(a.api, { perJobCostCeilingUsd: 7.5, costCeilingUsd: 60 })
  assert.deepEqual(b, a)
  assert.equal(out.split('\n').length, text.split('\n').length)
})

test('the page: refuses strangers and wrong keys, saves a good key, turns the switch to API', async () => {
  fs.writeFileSync(envFile, 'SHM_AUTH=on\n')
  const seen = []
  const provider = { ready: async () => {
    seen.push(process.env.HF_API_KEY)
    return process.env.HF_API_KEY === 'good' ? { ok: true, reason: null } : { ok: false, reason: 'the Higgsfield API key was not accepted' }
  } }
  let url
  const done = askForKey({ provider, envFile, open: (u) => { url = u } })
  while (!url) await new Promise((r) => setTimeout(r, 5))
  const { origin, port } = new URL(url)
  const post = (body, headers = { origin }) => fetch(url, { method: 'POST', headers, body: JSON.stringify(body) })
  const good = { id: 'good', secret: 'very-secret' }

  const page = await fetch(url)
  assert.match(await page.text(), /Check and save/)
  assert.match(page.headers.get('content-security-policy'), /default-src 'none'/)
  assert.equal((await fetch(`${origin}/`)).status, 404)
  assert.equal((await post(good, { origin: 'https://evil.example' })).status, 403)
  assert.equal((await post(good, {})).status, 403)
  const rebound = await new Promise((r) => http.get({ host: '127.0.0.1', port, path: new URL(url).pathname, headers: { host: `evil.example:${port}` } }, (res) => { res.resume(); r(res.statusCode) }))
  assert.equal(rebound, 404)
  assert.deepEqual(seen, [])

  const wrong = await (await post({ id: 'wrong', secret: 'x' })).json()
  assert.deepEqual([wrong.ok, wrong.message], [false, 'Not saved: the Higgsfield API key was not accepted.'])
  assert.equal(fs.readFileSync(envFile, 'utf8'), 'SHM_AUTH=on\n')
  assert.deepEqual([process.env.HF_API_KEY, currentProvider()], [undefined, 'cli'])

  const right = await (await post(good)).json()
  assert.equal(right.ok, true)
  assert.ok(!right.message.includes('very-secret'))
  assert.deepEqual(await done, { saved: true, note: null })
  assert.deepEqual({ ...parseEnv(fs.readFileSync(envFile, 'utf8')) }, { SHM_AUTH: 'on', HF_API_KEY: 'good', HF_API_SECRET: 'very-secret' })
  assert.equal(currentProvider(), 'api')
  assert.deepEqual(fs.readdirSync(TMP).sort(), ['.env.local', '.provider.json'])
})

test('a page nobody fills in closes and saves nothing', async () => {
  const file = path.join(TMP, 'none')
  assert.deepEqual(await askForKey({ provider: {}, envFile: file, open: () => {}, waitMs: 30 }), { saved: false, note: null })
  assert.equal(fs.existsSync(file), false)
})
