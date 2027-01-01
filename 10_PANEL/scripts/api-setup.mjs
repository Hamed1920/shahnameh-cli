#!/usr/bin/env node
/**
 * Puts this computer's Higgsfield API key into .env.local ("parsa API" in a Claude chat).
 *
 *   node scripts/api-setup.mjs                      open a page that asks for the key, check it, save it
 *   node scripts/api-setup.mjs --check              is there a key, is it accepted, prices, limits
 *   node scripts/api-setup.mjs --limits 10 50       dollars per job, dollars per window
 *
 * The key is typed into a page served by this process on 127.0.0.1, never into a chat or a
 * command line, so it is in no transcript or shell history. It is sent to Higgsfield only, to
 * check it, and never printed. Nothing here generates or spends: the check and the prices are free.
 */
import { randomBytes } from 'node:crypto'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { configPath, loadConfig } from '../worker/lib/config.mjs'
import { apiKeyPresent, currentProvider, refreshApiKey, setProvider } from '../worker/lib/provider-setting.mjs'
import { createApiProvider } from '../worker/lib/providers/api.mjs'

const PANEL = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const CONSOLE_URL = 'https://console.higgsfield.ai'
const WAIT_MS = 15 * 60_000

/** .env.local, or a test's own file (sandbox only, like SHM_CONFIG). */
const envPath = (env = process.env) => (env.SHM_ENV_FILE && env.SHM_HIGGSFIELD_JS ? path.resolve(env.SHM_ENV_FILE) : path.join(PANEL, '.env.local'))

/**
 * What was pasted as { id, secret }, or { error }. Forgiving about how it was copied: whole
 * .env lines, quotes, spaces, or "id:secret" in either box.
 */
export function readKey(idText, secretText) {
  const clean = (s, name) => String(s ?? '').trim().replace(new RegExp(`^(export\\s+)?${name}\\s*=\\s*`), '').trim().replace(/^(['"])(.*)\1$/s, '$2').trim()
  const both = `${idText ?? ''}\n${secretText ?? ''}`
  const line = (name) => both.match(new RegExp(`^\\s*(?:export\\s+)?${name}\\s*=\\s*(\\S+)`, 'm'))?.[1]
  let id = clean(line('HF_API_KEY') ?? idText, 'HF_API_KEY')
  let secret = clean(line('HF_API_SECRET') ?? secretText, 'HF_API_SECRET')
  const joined = [id, secret].filter(Boolean)
  if (joined.length === 1 && /^[^:]+:[^:]+$/.test(joined[0])) [id, secret] = joined[0].split(':')
  if (!id || !secret) return { error: 'Both parts are needed: the key ID and the secret.' }
  // Also what keeps the file safe: no quotes, spaces, # or $ that .env would read as something else.
  if (![id, secret].every((v) => /^[A-Za-z0-9._~+/=-]+$/.test(v))) return { error: 'That has characters a key cannot have. Copy it again from the console.' }
  return { id, secret }
}

/** .env text with the two values set and every other line as it was. */
export function withKey(text, { id, secret }) {
  const src = text.replace(/^\uFEFF/, '')
  const eol = src.includes('\r\n') ? '\r\n' : '\n'
  const lines = src === '' ? [] : src.replace(/\r?\n$/, '').split(/\r?\n/)
  for (const [name, value] of [['HF_API_KEY', id], ['HF_API_SECRET', secret]]) {
    const rx = new RegExp(`^\\s*(export\\s+)?${name}\\s*=`)
    const at = lines.findIndex((l) => rx.test(l))
    if (at < 0) lines.push(`${name}=${value}`)
    else lines[at] = `${name}=${value}`
    for (let i = lines.length - 1; i > at && at >= 0; i--) if (rx.test(lines[i])) lines.splice(i, 1)
  }
  return lines.join(eol) + eol
}

function saveKey(file, key) {
  let text = ''
  try { text = fs.readFileSync(file, 'utf8') } catch (e) { if (e.code !== 'ENOENT') throw e }
  const tmp = `${file}.${process.pid}.tmp`
  try {
    fs.writeFileSync(tmp, withKey(text, key), { mode: 0o600 })
    fs.renameSync(tmp, file)
  } finally {
    fs.rmSync(tmp, { force: true })
  }
}

const useKey = ({ id, secret }) => { process.env.HF_API_KEY = id; process.env.HF_API_SECRET = secret }

/** Lack of funds is not a wrong key: it is saved, and said. */
const fundsOnly = (reason) => /funds/.test(reason ?? '')

/** Real prices for the usual jobs. Free: the estimate endpoint makes nothing. */
async function prices(provider) {
  const { models } = JSON.parse(fs.readFileSync(path.join(PANEL, 'worker', 'API_CATALOG.json'), 'utf8'))
  const asks = [
    ['Seedance 2.5, 15 s, 480p draft', 'seedance_2_5', { duration: 15, resolution: '480p' }],
    ['Seedance 2.5, 15 s, 1080p', 'seedance_2_5', { duration: 15, resolution: '1080p' }],
    ['Seedance 2.5, 15 s, 4k', 'seedance_2_5', { duration: 15, resolution: '4k' }],
  ]
  return Promise.all(asks.map(async ([label, model, params]) => {
    const r = await provider.estimate(model, { prompt: 'a quiet hall', aspect_ratio: '16:9', ...params }, { entry: models[model] })
    return `PRICE  ${label}: ${r.amount ? `$${r.amount.value.toFixed(2)}` : `not available (${r.error})`}`
  }))
}

function limits() {
  const { api, costWindowHours } = loadConfig()
  const [job, window] = [api?.perJobCostCeilingUsd, api?.costCeilingUsd]
  return job > 0 && window > 0
    ? `LIMITS  $${job} a job, $${window} per ${costWindowHours} hours`
    : 'LIMITS  not set: the API can show prices but generates nothing until both are chosen'
}

/** Change the two numbers and nothing else in config.json. */
export function withLimits(text, perJob, window) {
  let out = text
  for (const [name, value] of [['perJobCostCeilingUsd', perJob], ['costCeilingUsd', window]]) {
    const rx = new RegExp(`("${name}"\\s*:\\s*)(null|[\\d.]+)`, 'g')
    if ([...out.matchAll(rx)].length !== 1) throw new Error(`could not find ${name} in config.json; set it by hand`)
    out = out.replace(rx, (_m, head) => head + value)
  }
  JSON.parse(out.replace(/^\uFEFF/, ''))
  return out
}

function openBrowser(url) {
  const [cmd, args] = process.platform === 'win32' ? ['rundll32', ['url.dll,FileProtocolHandler', url]]
    : process.platform === 'darwin' ? ['open', [url]] : ['xdg-open', [url]]
  const child = spawn(cmd, args, { stdio: 'ignore', detached: true })
  child.on('error', () => {}) // the address is printed as well
  child.unref()
}

const PAGE = `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Connect the Higgsfield API</title>
<style nonce="NONCE">
*{box-sizing:border-box}html{color-scheme:dark;background:#0a0a0a;scrollbar-gutter:stable}
body{margin:0;min-height:100dvh;display:grid;place-items:center;padding:24px;color:#f5f5f5;font:15px/1.5 ui-sans-serif,system-ui,'Segoe UI',sans-serif}
main{width:100%;max-width:440px;background:#141414;border:1px solid #2a2a2a;border-radius:14px;padding:28px}
h1{font-size:20px;line-height:1.3;margin:0 0 6px;text-wrap:balance}p{margin:0;color:#b0b0b0}a{color:#f5f5f5;text-underline-offset:3px}
label{display:block;margin:20px 0 6px;font-weight:500}.box{display:flex;background:#0f0f0f;border:1px solid #3b3b3b;border-radius:9px}
.box:focus-within{border-color:#fafafa;box-shadow:0 0 0 1px #fafafa}
input{flex:1;min-width:0;height:44px;padding:0 12px;border:0;outline:0;background:none;color:inherit;font:14px ui-monospace,'Cascadia Mono',Consolas,monospace}
input::-ms-reveal{display:none}
button{font:inherit;cursor:pointer;border:0;border-radius:8px}button:focus-visible,a:focus-visible{outline:2px solid #fafafa;outline-offset:2px}
.see{width:60px;background:none;color:#b0b0b0}.see:hover{color:#f5f5f5}
.go{width:100%;height:46px;margin-top:20px;background:#fafafa;color:#0a0a0a;font-weight:600}.go:hover{background:#e4e4e4}.go:disabled{opacity:.55;cursor:default}
#say{min-height:46px;margin-top:14px}#say.bad{color:#f0645c}#say.good{color:#4cc38a}
</style>
<main><h1>Connect the Higgsfield API</h1>
<p>Create or copy a key at <a href="${CONSOLE_URL}" target="_blank" rel="noreferrer">console.higgsfield.ai</a>. It is checked with Higgsfield, then saved on this computer only.</p>
<form id="f" autocomplete="off" novalidate>
<label for="id">Key ID</label><div class="box"><input id="id" type="password" autocomplete="off" spellcheck="false" autofocus><button class="see" type="button" aria-controls="id" aria-label="Show key ID">Show</button></div>
<label for="secret">Secret</label><div class="box"><input id="secret" type="password" autocomplete="off" spellcheck="false"><button class="see" type="button" aria-controls="secret" aria-label="Show secret">Show</button></div>
<button class="go">Check and save</button></form><p id="say" role="status"></p></main>
<script nonce="NONCE">
const f=document.getElementById('f'),say=document.getElementById('say'),go=f.querySelector('.go'),el=i=>document.getElementById(i)
const tell=(t,c='')=>{say.textContent=t;say.className=c}
for(const b of f.querySelectorAll('.see'))b.onclick=()=>{const i=el(b.getAttribute('aria-controls')),h=i.type==='password';i.type=h?'text':'password';b.textContent=h?'Hide':'Show'}
f.onsubmit=async e=>{e.preventDefault();go.disabled=true;tell('Checking with Higgsfield...')
try{const r=await fetch(location.href,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({id:el('id').value,secret:el('secret').value})});const j=await r.json()
tell(j.message,j.ok?'good':'bad');if(j.ok){el('id').value=el('secret').value='';for(const x of f.querySelectorAll('input,button'))x.disabled=true;return}}
catch{tell('This page is no longer connected. Say "parsa API" again to open a new one.','bad')}go.disabled=false}
</script></html>`

/**
 * Serve the page until a key is saved. Resolves to { saved, note }. Only this computer can reach
 * it, only at an address with a random part, and only the page itself may post to it.
 */
export async function askForKey({ provider = createApiProvider(), envFile = envPath(), open = openBrowser, onUrl = () => {}, waitMs = WAIT_MS } = {}) {
  const secretPath = `/${randomBytes(18).toString('hex')}`
  let finish
  const finished = new Promise((r) => { finish = r })
  let busy = false
  const server = http.createServer(async (req, res) => {
    const origin = `http://127.0.0.1:${server.address().port}`
    const nonce = randomBytes(12).toString('hex')
    const send = (code, type, body) => res.writeHead(code, {
      'content-type': type, 'cache-control': 'no-store', 'referrer-policy': 'no-referrer', 'x-content-type-options': 'nosniff',
      'content-security-policy': `default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'; connect-src 'self'; form-action 'none'; base-uri 'none'; frame-ancestors 'none'`,
    }).end(body)
    const answer = (code, ok, message) => send(code, 'application/json', JSON.stringify({ ok, message }))
    if (`http://${req.headers.host}` !== origin || req.url !== secretPath) return send(404, 'text/plain', 'Not found')
    if (req.method === 'GET') return send(200, 'text/html; charset=utf-8', PAGE.replaceAll('NONCE', nonce))
    if (req.method !== 'POST' || req.headers.origin !== origin) return send(403, 'text/plain', 'Refused')
    if (busy) return answer(409, false, 'Still checking the last one.')
    busy = true
    const before = { id: process.env.HF_API_KEY, secret: process.env.HF_API_SECRET }
    let saved = false
    try {
      let body = ''
      for await (const chunk of req) if ((body += chunk).length > 10_000) return answer(413, false, 'That is too long to be a key.')
      const typed = JSON.parse(body)
      const key = readKey(typed.id, typed.secret)
      if (key.error) return answer(400, false, key.error)
      useKey(key)
      const r = await provider.ready()
      if (!r.ok && !fundsOnly(r.reason)) return answer(400, false, `Not saved: ${r.reason}.`)
      saveKey(envFile, key)
      setProvider('api')
      saved = true
      const note = r.ok ? null : r.reason
      res.on('close', () => finish({ saved: true, note }))
      answer(200, true, note ? `Saved, but ${note}.` : 'Key accepted and saved. You can close this tab and go back to Claude.')
    } catch (e) {
      if (!res.headersSent) answer(500, false, `Not saved: ${e.code ?? 'something went wrong'}. Try again.`)
    } finally {
      busy = false
      if (!saved) for (const [name, v] of [['HF_API_KEY', before.id], ['HF_API_SECRET', before.secret]]) if (v === undefined) delete process.env[name]; else process.env[name] = v
    }
  })
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve) })
  const url = `http://127.0.0.1:${server.address().port}${secretPath}`
  onUrl(url)
  open(url)
  const timer = setTimeout(() => finish({ saved: false, note: null }), waitMs)
  const result = await finished
  clearTimeout(timer)
  server.close()
  server.closeAllConnections()
  return result
}

async function main([mode, ...rest]) {
  if (mode === '--limits') {
    const [job, window] = rest.map(Number)
    if (rest.length !== 2 || ![job, window].every((n) => Number.isFinite(n) && n > 0) || job > window) {
      console.error('Usage: --limits <dollars per job> <dollars per window>, both above 0, the first no larger than the second')
      return 2
    }
    fs.writeFileSync(configPath(), withLimits(fs.readFileSync(configPath(), 'utf8'), job, window))
    console.log(limits())
    return 0
  }
  if (mode && mode !== '--check') { console.error(`unknown option ${mode}`); return 2 }

  const provider = createApiProvider()
  if (mode === '--check') {
    refreshApiKey(envPath())
    if (!apiKeyPresent()) { console.log('KEY  none on this computer'); return 1 }
    const r = await provider.ready()
    console.log(r.ok ? 'KEY  accepted' : `KEY  ${fundsOnly(r.reason) ? 'saved, but' : 'problem:'} ${r.reason}`)
    if (!r.ok) return 1
  } else {
    const r = await askForKey({ provider, onUrl: (url) => console.log(`WAITING  a page has opened in the browser. If not, open ${url}`) })
    if (!r.saved) { console.log('KEY  not saved: nobody filled in the page in 15 minutes'); return 1 }
    console.log(r.note ? `KEY  saved, but ${r.note}` : 'KEY  accepted and saved in 10_PANEL/.env.local')
  }
  for (const line of await prices(provider)) console.log(line)
  console.log(limits())
  console.log(`SWITCH  ${currentProvider().toUpperCase()}`)
  return 0
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  process.exitCode = await main(process.argv.slice(2))
}
