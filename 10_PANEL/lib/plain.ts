/**
 * The worker's reasons, as a sentence for Hamed rather than for whoever wrote
 * the worker: no config keys, no shell commands, no file names he never sees.
 *
 * Applied where a reason is shown, not where it is written, so the reasons
 * already in state.json and the result files read well too. A reason nothing
 * here recognises is shown as it is -- the worker's own words beat a guess.
 * Client-safe.
 */

const n = (s: string) => Number(s).toLocaleString('en-GB')

const RULES: [RegExp, (m: RegExpMatchArray) => string][] = [
  [/^(\d+) credits is more than perJobCostCeilingCredits (\d+)/,
    (m) => `Costs ${n(m[1])} credits, more than the ${n(m[2])} one job may cost. Change the settings, or raise the limit.`],
  [/^(\d+) credits would pass costCeilingCredits (\d+) for the last (\d+) h \((\d+) spent across all projects\)/,
    (m) => `Costs ${n(m[1])} credits, and ${n(m[4])} of the ${n(m[2])} allowed in ${m[3]} hours are spent. It starts by itself as older spending drops out of the window.`],
  // ---- the Higgsfield API: dollars, its own key, its own records (worker/lib/providers/api.mjs)
  [/^set the API spend limits/,
    () => 'Waiting: no dollar limits are set for the Higgsfield API, so nothing is generated or charged. Whoever looks after this computer sets a limit per job and a total limit in the worker settings.'],
  [/^These jobs will wait: set the API spend limits/,
    () => 'These jobs will wait: no dollar limits are set for the Higgsfield API yet. They start once whoever looks after this computer sets them.'],
  [/^(\$[\d,.]+) is more than api\.perJobCostCeilingUsd (\$[\d,.]+)/,
    (m) => `Costs ${m[1]}, more than the ${m[2]} one job may cost through the API. Change the settings, or raise the limit.`],
  [/^(\$[\d,.]+) would pass api\.costCeilingUsd (\$[\d,.]+) for the last (\d+) h \((\$[\d,.]+) spent or running/,
    (m) => `Costs ${m[1]}, and ${m[4]} of the ${m[2]} allowed through the API in ${m[3]} hours are spent. It starts by itself as older spending drops out of the window.`],
  [/^(\$[\d,.]+) is more than the (\$[\d,.]+) left under api\.costCeilingUsd for the last (\d+) h/,
    (m) => `${m[1]} is more than the ${m[2]} left to spend through the API in ${m[3]} hours. The rest starts by itself as older spending drops out.`],
  [/^an earlier API job is still unfinished and what it costs is not known/,
    () => 'Waiting: an earlier API job is unfinished and its cost is not known yet. This starts once that one has been picked up again.'],
  [/^given up after 8 days without a result/,
    () => 'No result came back in 8 days. It may have been charged: check the Higgsfield console before running it again.'],
  [/^this job may already have been bought: check the (\w+)/,
    (m) => `This may already have been paid for. Check the ${m[1]} console before running it again.`],
  [/^still at (Higgsfield|BytePlus); it is checked again shortly/,
    (m) => `Still being made at ${m[1]}. It is checked again by itself and is not paid for twice.`],
  [/^made and paid for, but its file could not be downloaded/,
    () => 'Made, but the file has not come down yet. It is fetched again by itself and is not paid for twice.'],
  [/^(Higgsfield|BytePlus) made it, but its file could not be downloaded in the (?:week|time)/,
    (m) => `${m[1]} made it, but the file could not be downloaded in the time it is kept.`],
  [/^another worker on this computer is already generating this job/,
    () => 'Another worker on this computer is already making this one.'],
  [/^this job was sent with a different API key/,
    () => 'This was sent with a different API key, and it is not known whether it was accepted. Put that key back, or check that account in the Higgsfield console first.'],
  // ---- BytePlus: the upscaler of API mode (worker/lib/providers/mediakit.mjs)
  [/^no BytePlus key is set[^;]*(;.*)?$/,
    () => 'No BytePlus key is set on this computer, so nothing can be upscaled in API mode.'],
  [/^BytePlus did not accept the key/,
    () => 'BytePlus did not accept the key on this computer. It needs an AI MediaKit key; a ModelArk key does not work.'],
  [/^BytePlus may or may not have accepted/,
    () => 'Not known yet whether BytePlus took this upscale. It is sent again in a way that cannot buy it twice.'],
  [/^no Higgsfield API key is set/,
    () => 'No Higgsfield API key is set on this computer.'],
  [/^HF_API_KEY or HF_API_SECRET .* characters a key cannot have/,
    () => 'The Higgsfield API key on this computer has characters a key cannot have. Paste it in again.'],
  [/^the Higgsfield API key was not accepted/,
    () => 'Higgsfield did not accept the API key on this computer.'],
  [/^this is a sandbox \(SHM_HIGGSFIELD_JS is set\)/,
    () => 'This is a test copy, so it does not reach the real Higgsfield API.'],
  [/^SHM_HIGGSFIELD_API_BASE is refused/,
    () => 'A test setting points the API at another computer, which is not allowed, so nothing was sent.'],
  [/^DO NOT RETRY BLINDLY/,
    () => 'Do not send this again yet: Higgsfield says it may already have been bought. Check the Higgsfield console first.'],
  [/^the Higgsfield API may or may not have accepted this job/,
    () => 'Not known yet whether Higgsfield took this job. It is sent again in a way that cannot buy it twice.'],
  [/^the submission record queue\/api\/.* is damaged/,
    () => 'The note of what was sent for this job is damaged, so it is not known whether it was bought. Check the Higgsfield console; whoever looks after this computer can then clear it.'],
  [/^could not save the submission record, so nothing was sent/,
    () => 'Nothing was sent: this computer could not save its note of the job. Check the disk has room.'],
  [/^something went wrong while this job was at Higgsfield/,
    () => 'Something went wrong while this job was at Higgsfield. It is picked up again.'],
  [/^Higgsfield does not know request \S+ for this API key/,
    () => 'Higgsfield does not know this job under the current API key. Check the Higgsfield console before running it again.'],
  [/^this job was already sent to the API, but it cannot be filed as things stand: (.*)$/,
    (m) => `This job was already sent to Higgsfield, but cannot be filed as things stand: ${plainReason(m[1])}`],
  [/^the Higgsfield API refused the request \(HTTP \d+\)(?:: (.*))?$/,
    (m) => (m[1] ? `Higgsfield refused this request: ${m[1]}` : 'Higgsfield refused this request.')],
  [/^(.+) has not been downloaded on this computer: run git lfs pull$/,
    (m) => `${m[1]} has not been downloaded to this computer yet. Pull the pictures and videos (git lfs pull), then it runs.`],
  [/^its submission record could not be checked, so it is not sent/,
    () => 'Not sent yet: this computer could not read its note of whether the job was already sent. It tries again.'],
  [/^could not reach the Higgsfield API/,
    () => 'Could not reach Higgsfield. Check the internet connection.'],
  [/^the Higgsfield API did not answer in time/,
    () => 'Higgsfield did not answer in time.'],
  [/^uploading (.+?) did not work[\s\S]*$/,
    (m) => `${m[1]} could not be sent to Higgsfield. It is tried again shortly.`],
  [/^the Higgsfield API could not take an upload/,
    () => 'Higgsfield could not take a file just now. It is tried again shortly.'],
  [/^the Higgsfield API answered HTTP \d+/,
    () => 'Higgsfield had a problem and did not answer properly. It is tried again.'],
  [/^the Higgsfield API is at its limit for this account/,
    () => 'Higgsfield is busy with this account. It goes again shortly.'],
  [/^this model is not taking requests just now/,
    () => 'This model is not taking requests just now. It goes again shortly.'],
  [/^the Higgsfield API refused for lack of funds/,
    () => 'Not enough money on the Higgsfield API account. Add funds in the Higgsfield console.'],
  [/^the Higgsfield API refused: /,
    () => 'Higgsfield refused: there is not enough money, or the key is switched off or out of date. Check both in the Higgsfield console.'],
  [/^the reference (.+?) could not be read/,
    (m) => `The reference ${m[1]} could not be read on this computer.`],
  [/^job \S+ may already have been bought(?:: its (\w+) API)?/,
    (m) => `This may already have been bought. Check the ${m[1] ?? 'Higgsfield'} console before running it again.`],
  [/^unknown provider '/,
    () => 'This was made by a different version of the panel, so this computer will not run it. Nothing was generated.'],
  [/could not be priced, so it will not generate: (.*)$/,
    (m) => `Higgsfield could not price it, so it will not run: ${plainReason(m[1])}`],
  [/Higgsfield CLI is not installed/i,
    () => 'The Higgsfield tool is not installed on this computer.'],
  [/no Higgsfield workspace is selected/i,
    () => 'Higgsfield needs a workspace chosen on this computer before it can run anything.'],
  [/Higgsfield CLI is not signed in/i,
    () => 'Higgsfield is not signed in on this computer.'],
  [/^Higgsfield did not finish within (.+?); it may still complete and be charged/,
    (m) => `Higgsfield did not finish within ${m[1]}. It may still finish, and be charged, on Higgsfield's side.`],
  [/^SHM_WORKER=off on this machine$/,
    () => 'Workers are switched off on this computer.'],
  [/^SHM_PROJECTS points at a copy without the stub CLI/,
    () => 'The panel is looking at test copies of the films without the test tool, so no worker runs: it would spend real credits.'],
  [/^SHM_ROOT is set for the panel/,
    () => 'The panel was started with a setting that stops it running workers (SHM_ROOT). Start it the usual way.'],
]

export function plainReason(reason: string | null | undefined): string {
  const r = String(reason ?? '').trim()
  if (!r) return ''
  for (const [rx, say] of RULES) {
    const m = r.match(rx)
    if (m) return say(m)
  }
  return r.charAt(0).toUpperCase() + r.slice(1)
}
