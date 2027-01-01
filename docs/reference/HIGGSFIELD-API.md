# Higgsfield API — captured surface

Read from the public docs at `https://docs.higgsfield.ai/docs/` on **2026-12-25**. **No request has
been made with a real key yet**, so everything here is what the documentation says, not what was
seen to happen. Re-check the pages before changing `worker/lib/providers/api.mjs`, and move items
out of **Not yet verified** as the live test settles them.

The CLI is still the default. See [HIGGSFIELD-CLI.md](HIGGSFIELD-CLI.md) for its surface.

## Sources

All under `https://docs.higgsfield.ai/docs/`; add `.md` to a page for its plain text.

| Page | What it settles |
|---|---|
| `authentication` | the `Authorization` header |
| `enterprise/access-control` | API keys, expiry, the `403` codes |
| `enterprise/data-retention` | how long inputs, outputs and uploads are kept, `DELETE` |
| `api-reference/headers` | `Idempotency-Key`, `Retry-After`, `X-Correlation-ID`, `Hf-Expires-After` |
| `concepts/requests` | statuses, outputs, cancel, delete, seven-day retention |
| `concepts/polling` | intervals, what to stop on |
| `concepts/idempotency` | safe resends |
| `concepts/errors` | status codes |
| `concepts/rate-limits`, `enterprise/capacity` | concurrency and the queue limit |
| `concepts/file-uploads` | upload URLs and content types |
| `concepts/billing-and-retention` | the estimate endpoint, refunds |
| `enterprise/usage-and-billing` | `GET /models/usage` |
| `models/seedance-2-5/*`, `models/seedance-2/*`, `models/grok-image-2/generate-and-edit`, `models/muse-image-2-0/*` | endpoints and schemas |

`llms.txt` there says the model catalogue lives at `https://console.higgsfield.ai`, and that
`openapi.json` is only supplementary: a model missing from it may still exist.

## CLI and API

| | CLI | API |
|---|---|---|
| Sign-in | the account the CLI is signed into, plus a workspace | `HF_API_KEY` and `HF_API_SECRET` in `10_PANEL/.env.local` |
| Money | plan credits | US dollars from a prepaid balance (funds expire a year after they are added) |
| Price before spending | `generate cost` | `POST /estimate/<endpoint>`, same body, answers `{"usd":"0.094"}` |
| Models | fetched from `model list` into `MODEL_CATALOG.json` | the committed `API_CATALOG.json`; no model-list endpoint is used |
| Seedance 2.5 | up to 4k | up to 4k |
| Seedance 2.5 draft finished at 1080p or 4k | yes | yes, within seven days (see **Seedance 2.5 drafts**) |
| Nano Banana, Seedream, Veo, Gemini | yes | no page in the public docs |
| Balance | `account status` | no balance endpoint documented; `GET /models/usage` gives estimated usage only |
| Local reference files | the CLI uploads them | upload first, send the URL |
| Lost response | search recent jobs | resend the same body with the same `Idempotency-Key` |
| Failed or moderated jobs | may be charged | not charged |

## Base and authentication

```
https://api.higgsfield.ai
Authorization: Key <key-id>:<key-secret>
```

Missing or wrong credentials answer `401 {"detail":"Invalid credentials"}`. The docs also accept
legacy `hf-api-key` / `hf-secret` headers; the worker does not use them.

`SHM_HIGGSFIELD_API_BASE` replaces the base and must be a loopback address (`localhost`,
`127.0.0.1`, `[::1]`), so the key can never be sent anywhere else. A sandbox
(`SHM_HIGGSFIELD_JS` set) without it cannot use the API at all.

The key check the worker makes: `GET /requests/00000000-0000-4000-8000-000000000000/status`.
`404` means the key was accepted, `401` that it was not. It costs nothing.

## Endpoints

```
POST /<model path>                      submit          Authorization, Idempotency-Key
POST /estimate/<model path>             price           same body, creates nothing
POST /files/generate-upload-url         upload, step 1  {"content_type": "image/png"}
PUT  <upload_url>                       upload, step 2  every upload_headers, NO Authorization
GET  /requests/{request_id}/status      poll
POST /requests/{request_id}/cancel      queued only: 202, or 400 once started      (not used)
DELETE /requests/{request_id}           delete a finished request's files          (not used)
GET  /models/usage                      usage analytics, "not a billing record"    (not used)
```

A submission answers `{ status: "queued", request_id, status_url, cancel_url }`. The worker builds
the status address from the base and `request_id` and never follows `status_url`, so the key only
goes to the host it was set up for.

## Request lifecycle

| Status | Final | Meaning |
|---|---|---|
| `queued` | no | waiting; can still be canceled |
| `in_progress` | no | generating |
| `completed` | yes | output URLs present |
| `failed` | yes | `error` may say why; not charged |
| `nsfw` | yes | rejected by moderation; not charged |
| `canceled` | yes | canceled before it started |

Outputs: `images[].url`, `video.url`, `audio.url`, `audios[].url`. Files are deleted **seven days**
after the request finishes (`expires_at`), so the worker downloads at once.

## Idempotency

- One key per intended generation, 1–255 visible ASCII characters (a UUID).
- The same key with the same endpoint and body returns the original `request_id`, without a second
  generation or charge. The replayed answer may say `queued` although the job has finished: poll.
- Field order does not matter. Array order, omitted fields, `null`s and **different URLs do**. This
  is why the whole body is saved before the first send.
- Same key, different request: `422 "Idempotency-Key was already used with different request
  parameters"`. Never answer it with a new key without finding out why.
- A request refused before acceptance does not use up the key.

The worker saves `{ jobId, key, endpoint, body, state, requestId, ... }` to
`<project>/00_PROJECT/queue/api/<jobId>.json` (untracked) before the POST and again after
acceptance, and removes it once the ledger row is written. After a crash it resumes from that file:
`accepted` is only polled, `submitting` is resent unchanged.

## Errors

| HTTP | Docs say | The worker, on submitting |
|---|---|---|
| `401` | bad credentials | holds: the key must be fixed |
| `402`, `403` | `403`: insufficient balance, or a disabled (`code` `api_key_disabled`) or expired (`api_key_expired`) key | holds: add funds or replace the key |
| `423` | model temporarily blocked | holds and retries |
| `429` | queue full (`account_queue_full`), with `Retry-After`; nothing made or charged | holds and retries |
| `503` | model not ready, or `admission_control_unavailable` | holds and retries |
| `400`, `404`, `413`, `415`, `422` | bad parameters, rejected input, or no such model | fails the job |
| `500`, `502`, `504`, network | ambiguous | resends with the same key and body a few times, then holds as unsure |

While polling, `401` / `403` hold the job, an unknown request id (`404`) is given five tries, and
other errors are polled again until `api.waitTimeout`. A request that is not finished by then is
never bought again: its record stays, and the next pass asks about the same request. The same goes
for a finished file that will not download. After 8 days (Higgsfield keeps files for 7) the worker
gives up and books it, a request without a result as `TIMED_OUT`, which the ceiling counts.

Every response carries `X-Correlation-ID`; 5xx reasons include it. Quote it, with the
`request_id`, to Higgsfield support.

## Limits

Concurrency is per account, sometimes also per model, and shown only in the console. Above it,
requests are accepted and sit as `queued`. The queue is capped at a multiple of the concurrency;
beyond that, `429`. The worker's own cap is `api.maxConcurrentGenerations` (4) in
`worker/config.json`, separate from the CLI's.

## Uploads

Content types: `image/jpeg`, `image/jpg`, `image/png`, `image/webp`, `image/gif`, `audio/wav`,
`audio/x-wav`, `video/mp4`. **No MP3 or M4A**: such a reference fails with a reason. The upload URL
lasts an hour. The worker takes the type from the file's bytes, refuses a git-LFS pointer file, and
remembers each `public_url` by file hash for five days in
`<project>/00_PROJECT/queue/api/uploads.json` (safe to delete). Pricing uploads nothing: the
estimate is sent one placeholder URL per reference (`https://example.com/reference-1.jpg`).
Uploaded files are kept apart from any one request and deleted within seven days
(`enterprise/data-retention`). The cache is also tied to the API base, so an address from the fake
API is never sent to the real one.

## Models captured

| Catalogue id | Endpoints (`POST /...`) |
|---|---|
| `seedance_2_5` | `bytedance/seedance-2.5/text-to-video`, `.../reference-to-video` |
| `seedance_2_0` | `bytedance/seedance-2.0/text-to-video`, `.../reference-to-video` |
| `grok_image_2_0` | `xai/grok-imagine-image-2.0` (both: generation without `image_urls`, editing with) |
| `muse_image_2_0` | `meta/muse-image-2.0/text-to-image`, `.../edit` |

The reference endpoint is used whenever anything is attached. Only the parameters an endpoint
lists are sent.

| Parameter | Seedance 2.5 | Seedance 2.0 | Grok Image 2.0 | Muse Image 2.0 |
|---|---|---|---|---|
| `prompt` | required for text | required for text | required | required |
| `duration` | 4–30, default 5 | 4–15, default 5 | | |
| `resolution` | 480p 720p 1080p 4k | 480p 720p 1080p 4k | 1k 2k | 1k 2k |
| `aspect_ratio` | 16:9 4:3 1:1 3:4 9:16 21:9 | same | auto and nine others | auto and ten others, default 9:16 |
| `generate_audio` | default true | default true | | |
| `bitrate_mode` | standard or high, default **high** | | | |
| `quality` | | | low or medium | |
| `image_urls` | up to 30 | up to 9 | up to 10 | 1–10 (edit) |
| `video_urls` | up to 10 | up to 3 | | |
| `audio_urls` | up to 10 | up to 3, never alone | | |

Seedance 2.5 takes at most 50 reference items in all; its text endpoint also has `output_format`
(mp4 or mov). Also documented and not used: Seedance
`image-to-video` (`image_url`, `end_image_url`), 2.5 `video-edit` and `video-extend`, and many
other video and image families. Adding one is data in the catalogue plus its schema check.

### Seedance 2.5 in 4k

Read on 2027-01-01. The model's pages on `open.higgsfield.ai/models/bytedance/seedance-2.5/` list `4k`
for both generation endpoints and for finishing a draft, at $1.1052 per second ($1.2309 with a video
reference), against $0.6518 and $0.7858 at 1080p. The schemas on `docs.higgsfield.ai` still stop at
`1080p`, so `build-api-catalog.mjs` reads the resolutions from the first. No 4k has been made with a
real key yet; if the API refuses it, the price check before the job says so and nothing is bought.

### Seedance 2.5 drafts

Read on 2026-12-28 from `https://open.higgsfield.ai/models/bytedance/seedance-2.5/finalize-draft/api-reference`.
The `docs.higgsfield.ai` pages did not mention it that day, so check both before saying the API lacks something.

- `draft: true` on a generation endpoint makes a real draft: always 480p, mp4, standard bitrate. Same
  price per second as an ordinary 480p. **Without it a 480p is an ordinary video and can never be finished.**
- `POST /bytedance/seedance-2.5/finalize-draft` with `{ draft_id, resolution }` renders that same draft
  (`draft_id` is the draft's `request_id`; `1080p` or `4k`; the worker asks for 1080p unless 4k was chosen). Prompt,
  references, sound, aspect ratio and length are the draft's. Priced like a new
  generation of that length at that resolution.
- Same account, a completed draft, and within seven days or before its `expires_at`, whichever is first
  (`draftExpiresAt` in the take's `job.json`). Later than that, a 1080p is a new generation.
- Not for US accounts, according to Higgsfield's changelog.
- API takes made before 2026-12-28 were sent without `draft`: their 1080p is always a new generation.

Seedance 2.0 has no drafts on the API: approving one makes a new 1080p generation.

## Setting it up

1. Create a key in [Higgsfield Console](https://console.higgsfield.ai) and add funds.
2. In `10_PANEL/.env.local` (never committed, never pasted into a chat):

   ```
   HF_API_KEY=<key id>
   HF_API_SECRET=<key secret>
   ```

3. Restart the panel: its server and the workers read the file when they start.
4. Set the dollar limits in `10_PANEL/worker/config.json`:

   ```json
   "api": { "perJobCostCeilingUsd": 5, "costCeilingUsd": 50 }
   ```

   (the numbers are only an example). `perJobCostCeilingUsd` holds any one job above it;
   `costCeilingUsd` caps the dollars spent in the last `costWindowHours` hours, counted from every
   project's ledger and from **every machine**, because one key spends one balance. While either is
   `null`, API batches are priced and **nothing generates**.
5. Switch to **API** beside the account at the bottom of the panel's sidebar (owner only).

The switch is kept in `.provider.json` at the repo root, per machine and untracked. It only decides
what the panel stamps on new requests and decisions; a job runs with the provider stamped on it,
so flipping the switch never touches anything already priced, queued or running.

## The catalogue

`10_PANEL/worker/API_CATALOG.json` is committed, has the shape of `MODEL_CATALOG.json` plus an
`api` block per model (endpoints, the parameters each takes, field names such as
`image_references` → `image_urls`, and the reference token), and is never fetched by the worker.
`scripts/build-api-catalog.mjs` reads the "Complete JSON schema" block of each model page (no key
needed) and writes nothing unless every page was read. Rebuild, then look over the diff and commit:

```powershell
cd 10_PANEL
node scripts/build-api-catalog.mjs
```

Never edit it by hand: change the script, then rebuild.

## Trying it without spending

`node scripts/stub-api.mjs [port]` is a stand-in API on `127.0.0.1` with **invented prices**. On a
sandbox copy, set `SHM_HIGGSFIELD_API_BASE` to the address it prints, set any dummy `HF_API_KEY` /
`HF_API_SECRET`, and set `SHM_HIGGSFIELD_JS` to the stub CLI. Failures are switched on by files in
its `STUB_DIR` (`fail-401`, `fail-403`, `fail-429`, `fail-503`, `drop-response`,
`fail-500-after-accept`, `fail-result`, `slow`, `result-nsfw`, `result-failed`, `no-output`); the script's header
describes each.

## Troubleshooting, by the reason shown

| Reason | What it means, what to do |
|---|---|
| `no Higgsfield API key is set: add HF_API_KEY and HF_API_SECRET to 10_PANEL/.env.local` | Both are needed. Say "parsa API" to Claude Code, or add them by hand. |
| `... has characters a key cannot have; paste them again` | Something stray came along with the copy. |
| `the Higgsfield API key was not accepted` | `401`. Wrong, revoked or mistyped key. |
| `the Higgsfield API refused: not enough funds, or the key is disabled or expired; ...` | `403` with no code that says which. Check the balance and the key; the job runs on a later pass. |
| `this Higgsfield API key is disabled: ...` / `... has expired: ...` | `403` with `api_key_disabled` / `api_key_expired`. Replace the key ("parsa API"). |
| `the Higgsfield API refused for lack of funds: add funds in the Higgsfield console` | `402`. Add funds; the job runs on a later pass. |
| `set the API spend limits (api.perJobCostCeilingUsd and api.costCeilingUsd in worker/config.json) before anything generates through the API` | Expected until both limits are set. Nothing was spent. |
| `<model> is not available through the Higgsfield API; switch to CLI for this model` | The model is not in `API_CATALOG.json`. Nothing is substituted. |
| `<model> takes no ... through the Higgsfield API` | That model's endpoint has no place for the reference. Remove it, or pick another model. |
| `<file> has not been downloaded on this computer: run git lfs pull` | The reference file is still a git-LFS pointer. |
| `<file> is an MP3 or M4A recording: the Higgsfield API takes only WAV` | Convert the recording to WAV. |
| `the Higgsfield API is at its limit for this account; it goes again shortly` | `429`. Retried by itself. |
| `this model is not taking requests just now; it goes again shortly` | `423` / `503`. Retried by itself. |
| `the Higgsfield API may or may not have accepted this job (...); it is sent again with the same key, so it cannot be bought twice` | Leave it: the next pass resends the same request. |
| `DO NOT RETRY BLINDLY: ... Idempotency-Key was already used ...` | The saved record and what Higgsfield holds disagree. Look for the job in the console before doing anything; the record is kept on purpose. |
| `the submission record queue/api/<jobId>.json is damaged ...` | It is not known whether the job was bought. Check the console first; only then delete that file. |
| `still at Higgsfield; it is checked again shortly and is not bought again: ...` | Not finished within `api.waitTimeout`, or not answered for. Leave it: the same request is asked about again. |
| `made and paid for, but its file could not be downloaded ...` | Leave it: the file is fetched again for the week Higgsfield keeps it. |
| `given up after 8 days without a result ...` | Look for the request in the console. The record is kept and Retry refuses; delete `queue/api/<jobId>.json` only if the console shows it was never made. |
| `an earlier API job is still unfinished and what it costs is not known ...` | Another job was sent and its price is unknown. Let its own project's worker run; this one follows by itself. |
| `this job was sent with a different API key ...` | An answer was lost, then the key was changed. Put the old key back, or check that account's console before deleting the record. |
| `... (an earlier attempt may have been accepted: check the Higgsfield console)` | The record is kept and Retry refuses. If the console does not show the job, delete `queue/api/<jobId>.json` and press Retry. |
| `Higgsfield does not know request <id> for this API key ...` | The key was changed to another account's, or the request is older than it keeps. Put that account's key back; if the console has no such job, delete its record. |
| `Higgsfield moderation rejected it (nsfw); it is not charged` | Change the prompt or references. |
| `this is a sandbox (SHM_HIGGSFIELD_JS is set): ...` / `SHM_HIGGSFIELD_API_BASE is refused: ...` | Intended: a sandbox needs the fake API, and the override must be on this computer. |

## Not yet verified

- **How a prompt points at a reference image on Seedance.** Its pages say nothing. Other models
  there use `@Image1` (Muse Video) or `<<<image_1>>>` (Cinema Studio). The catalogue sends
  `@Image{n}`; prompts are stored with `<<<image_N>>>` and translated only in the request body.
- **Real prices** for our usual jobs (15 s Seedance at 480p and 1080p, with references).
- **This account's limits**: concurrency, queue size, and which models it may use.
- **Whether the estimate accepts placeholder reference URLs**, or whether the price depends on the
  real files.
- How long an uploaded `public_url` really stays usable (the data-retention page says uploads are
  deleted within seven days, which is no promise of how long one lasts).
- That the key check answers `404` for the all-zero request id.
- The exact wording of a real `403`, `429` and `503`.
