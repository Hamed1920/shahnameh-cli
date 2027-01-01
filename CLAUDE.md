# Film Making for Dummies

A system for making films with generative video, driven through Higgsfield. One repo, one set of
rules, any number of films.

The repo root is the **system**: the panel and its worker, the PowerShell tools, the docs, the
project template. Every **project** — one film — is a top-level folder beside them holding its own
`project.json`, registries, assets and queue. `shahnameh-cli/` is the first one (code `SHM`).

Prompts are authored in the panel's **Prompts** page, or in **Claude Chat** / **Claude Cowork**.
This CLI **executes** them, owns the filesystem, and owns every ID. See `docs/SYNC_PROTOCOL.md`.

## Pending: a panel that renders but does not respond (delete this section once done)

Since 2026-09-24 the panel on the main machine (the one whose Higgsfield account has the credits)
renders but does not respond: Submit and "Add these" stay disabled, so nothing reaches the queue.
The committed code works on another machine, so the cause is on that one. **At the start of a
session on the main machine** (`higgsfield workspace status` shows the credits), before anything
else:

1. With the panel running the usual way (`npm run up`), run
   `powershell.exe -NoProfile -ExecutionPolicy Bypass -File "tools\Check-Panel.ps1"` and read
   `%TEMP%\fmfd-panel-check.txt`.
2. Remedies, in this order. Say what you found and what you are about to do before each one:
   - Something other than this panel listens on port 3000 (an old panel from the old
     `Kagu\shahnameh-cli` folder, another Next app): name it and ask before stopping it.
   - The `.next` build cache is older than the last pull: stop the panel, delete `10_PANEL\.next`,
     start it again.
   - `higgsfield workspace status` says no workspace: `higgsfield workspace list`, then
     `higgsfield workspace set <id>` for the paid workspace (ask which).
   - The panel is being opened at `127.0.0.1` or the machine's network address: use
     `http://localhost:3000` (only `127.0.0.1` is allowed besides localhost).
   - `node -v` is older than 22.6: install Node 24 LTS.
3. If the Prompts page still does not respond, ask the user to open DevTools (F12) → Console on it
   and paste the red errors.
4. Record what the cause was in `shahnameh-cli/00_PROJECT/PROJECT_LOG.md`, then delete this section
   and commit.

## Which project?

Everything below happens inside one project. Before touching anything, know which:

1. The user names it ("Shahnameh", `shahnameh-cli`, `SHM`) → that one.
2. Only one folder in the repo has a `project.json` → that one.
3. Otherwise **ask**. Never guess, and never spread one session's work across two projects.

A folder is a project because it contains `project.json`:
`{ schema, name, slug, code, description, mark, created }`. The `slug` is the folder name and the
first URL segment in the panel; the `code` is the ID prefix. Nothing registers a project anywhere
else.

## Read these first

Run `/project-log` at the start of a session, or read directly:

1. `<project>/00_PROJECT/PROJECT_LOG.md` — current state and history
2. `<project>/00_PROJECT/OPEN_QUESTIONS.md` — decisions waiting on Hamed
3. `docs/INDEXING.md` — the naming and numbering law. **Non-negotiable.**
4. `docs/SYNC_PROTOCOL.md` — how prompts get here from Chat / Cowork
5. `<project>/00_PROJECT/registry/ENTITIES.csv` — that project's master index

## Hard rules

- **Every asset has an ID.** `<CODE>-KIND-NNN-SLUG`, per `docs/INDEXING.md`, where `<CODE>` is the
  `code` in that project's `project.json` (`SHM` for Shahnameh). Short form `KIND-NNN` is fine in
  conversation. Never refer to anything by loose description — there are three staffs.
- **Only the ID prefix differs between projects.** Kinds, the kind → folder map, statuses, roles
  and the `EPnnn/SQnn/SCnnn/SHnnnn` shape are system-wide (`10_PANEL/worker/lib/ids.mjs`).
  One layer sits on top: a project whose `project.json` says `"structure": "blocks"` (Persimmon
  Dreams, code `PD`) is shown as **Sequence → Block** with no Shot level. Underneath it is still
  episodes and scenes: Sequence `PD-S01` is episode `PD-EP001`, Block `PD-S01-B003` is
  `PD-EP001-SC003-SH0010` (`10_PANEL/lib/structure.ts`). The worker, filing and the validator
  see only the internal ids; people see only the display ids. See `docs/INDEXING.md` §7b.
- **Different object → different number. Same object, different look → new `_V`. Same look,
  re-rolled → new `_T`.**
- **Only the CLI allocates numbers.** Chat and Cowork propose `NEW/KIND/SLUG`; the CLI assigns.
  This is the only reason collisions are impossible. Never allocate one by hand either — let
  `Ingest-Jobs.ps1` do it, or the worker: when it files a reviewer upload proposed as a new
  entity, or when it approves a Prompts-page batch with a `NEW/KIND/SLUG` row (same max+1 rule,
  `nextEntityNumber` in `worker/lib/promote.mjs`). Scene numbers work the same way: a Prompts-page
  row targeting `NEXT/EPnnn` gets the next free `SCnnn-SH0010` at approval, past every scene in
  that project's `QUEUE.jsonl` or on disk (`assignScenes` in `worker/lib/scenes.mjs`). Numbers are
  per project: `SHM-PRP-001` and another project's `XXX-PRP-001` are unrelated.
  **The one exception is a blocks project's sequences and blocks**: their numbers come from the
  database, allocated in one locked transaction when someone makes a sequence or block on the
  Sequences page (`10_PANEL/lib/pd-store.ts`), never reused, retired only. Its Prompts page refuses
  `NEXT/EPnnn`; a generation targets an existing block. Entity numbers there still come from the
  worker as above.
- **Numbers are never reused**, including after `RETIRED`.
- **Never move or rename an asset** without updating that project's
  `00_PROJECT/registry/ASSET_MANIFEST.csv`.
- **Never auto-create a missing target entity** to make a job succeed. Reject and ask.
- **The validator must pass** before you finish any session that touched files or registries.
- Anything you can't classify goes in the project's `99_INBOX/`, never a project root and never
  the repo root. Loose files Hamed drops in the repo root are an intake, not a home — see
  **Files dropped in the root** below.
- **The worker is the only process that moves asset files or edits the CSV registries.** The
  panel appends to JSONL, plus two exceptions. First, it drops raw reviewer uploads into
  `09_OUTPUT/_uploads/<id>/` — a Review decision, a References add, or a Regenerate request —
  which the worker then names, files and registers. The
  References page works the same way: it appends requests (rename, retire, archive, move, role,
  main look, add) to `00_PROJECT/review/INDEX_OPS.jsonl` and the worker applies them
  (`worker/lib/index-ops.mjs`). Assigning footage to another episode, from the Gallery or Decided
  page, is one more of those requests (`move-shot`); the worker moves the files, numbers the new
  scene and records the move in `00_PROJECT/queue/SHOT_MOVES.jsonl`. The Prompts page and Regenerate append to
  `00_PROJECT/review/JOB_REQUESTS.jsonl`; the worker validates and prices, and only after Hamed
  approves the priced batch in the panel does it queue the jobs (`worker/lib/job-requests.mjs`).
  Files dropped onto a Prompts row travel with the batch (`_uploads/<request id>/`) and are filed
  when the worker validates it. The **reference studio** is the same channel: `studio.price`,
  then `studio.approve` (the priced Generate button is the approval), `studio.pick` to file a
  result, and `studio.close` (`worker/lib/studio.mjs`). A studio try for a new thing carries a
  proposal and is numbered only at the pick. Pictures dropped into the studio are inputs in
  `_uploads/<session>/`, never filed.
  Second, **creating a project**: the picker's "start a new project" form copies
  `templates/project/` into a new folder, writes its `project.json` and adds the folder to
  `.gitignore`'s allowlist (`10_PANEL/lib/scaffold.ts`). Creating empty registries is not writing
  to them — a project with no folder has no worker yet — and the panel never edits an existing
  registry. Don't add a third writer.
- **Claude may append an index-op request, exactly as the panel does.** Writing an `add` record to
  `00_PROJECT/review/INDEX_OPS.jsonl` with the images staged under `09_OUTPUT/_uploads/<op-id>/`
  is requesting, not writing: the worker still allocates every number, names every file and writes
  every registry row. That is the sanctioned way to file something without Hamed clicking through
  the References dialog. Never hand-edit a CSV registry or move a filed asset to achieve the same
  thing.
- **Copying entities between projects is the same request, aimed at the other project.** The
  References page's "Copy to project…" (`app/[project]/references/copy-actions.ts`,
  `lib/copy-assets.ts`) stages each look under the *target's* `09_OUTPUT/_uploads/<op-id>/` and
  appends one `add` op to the *target's* `INDEX_OPS.jsonl`; the target's worker numbers it with its
  own code and files it. The source is only read. An entity whose name the target already has is
  left out, never doubled.
- **Finish, new and upscale are three different things. Never swap the words or the buttons.**

  | Word | Works on | What happens | Where | Record |
  |---|---|---|---|---|
  | **Finish** | a draft, once | Seedance renders that same draft in 1080p or 4K: the video that was approved, with real detail | Review: **Accept**, then "Accept and finish in 4K" | decision `accepted` (`finalResolution`), or request `finalize`; the job has `draftJobId` |
  | **Make new** | a draft that cannot be finished | a new generation from the same prompt; it can look different | the same place, worded "Make a new 4K" | the same, with no `draftJobId` |
  | **Upscale** | a finished video | another tool enlarges the file; Seedance is not involved | Review, or Decided once it is accepted: the blue **Upscale** box under the video | requests `upscale.price`, `upscale.approve`; the job has `upscale` |

  "Make this draft 4K" means finish. "Make this 1080p video 4K" means upscale. Asked only for "4K",
  look at the take: a draft is finished, a finished video is upscaled. A draft that can still be
  finished is refused by the upscaler (`draftToFinish`). Say which of the three you did.
- **Upscale never generates.** The Upscale button on Review and Decided sends the take's own video to
  an upscaler: ByteDance, ByteDance Pro or Topaz through Higgsfield in CLI mode (credits; Topaz has no
  live price, so the button says "about" and the approved estimate is what is booked), ByteDance's through BytePlus in API mode
  (dollars, its own key `BYTEPLUS_MEDIAKIT_API_KEY`; `docs/reference/BYTEPLUS-UPSCALE.md`).
  `worker/lib/upscale.mjs`: `upscale.price`, then `upscale.approve` at the price shown. The result is a job with `upscale` on it and its own take on
  Review. It is not a final of its draft, and it is never regenerated: regenerate the take it came from.
- **A video from outside is uploaded on Review** ("Upload a video") and can be
  upscaled there. (A video accepted in the panel needs no upload: its card on Decided has the Upscale box.) The panel stages it in `_uploads/<request id>/` and asks
  (`video.upload`); the worker makes it a take of an existing shot, or of the next free scene
  (`worker/lib/video-upload.mjs`). Its queue record carries `uploaded` and `model: "upload"`, holds the
  shot number and is never run, priced or regenerated. Not for blocks projects yet.
- **Nothing is deleted from the index.** Retiring keeps an entity's number and files. Archiving a
  look moves it to `09_OUTPUT/_archive/` with its registry row saved, so it can be restored.
  Renaming changes the ID wording and the files, never the number.
- **Append-only history is never rewritten.** When footage moves to another episode its old shot
  id stays in `QUEUE.jsonl` and `REVIEW_LOG.jsonl` — that is what happened — and `SHOT_MOVES.jsonl`
  is what reads it forward. Don't be tempted to edit the history instead.
- **When testing a worker against a sandbox copy (`SHM_PROJECTS`, or `SHM_ROOT` on a copied
  project folder), it still spends real credits** unless `SHM_HIGGSFIELD_JS` points at the stub
  CLI. Mark every sandbox queue job processed before any non-dry pass. API jobs in a sandbox need
  the fake API and are blocked otherwise (see **CLI or API**).
- **Never mark a learning `approved` yourself** — only Hamed does, in the panel. Only approved
  rules reach a prompt.
- **Never spend credits without pricing first.** `generate cost` before `generate create`; on the
  API, the estimate endpoint before any submission (see **CLI or API**).
- **Models come from the catalogue.** `10_PANEL/worker/MODEL_CATALOG.json` is fetched by the
  worker from `higgsfield model list` / `model get`; never edit it by hand. Image vs video, the
  reference limit, and whether references go as a list or a start frame all come from it
  (`worker/lib/model-schema.mjs`), never from a model's name. (The API's catalogue is a separate,
  committed file; see **CLI or API**.) Defaults: `seedance_2_5` for video,
  `nano_banana_pro` for images; `pinnedModels` in `config.json` only orders the pickers.
- **The spend ceiling is a rolling window, per machine's account** (CLI; the API's dollar ceiling
  is under **CLI or API**). `costCeilingCredits` per
  `costWindowHours` in `10_PANEL/worker/config.json`, summed from **every** project's
  `00_PROJECT/sync/JOB_LEDGER.csv` rows that **this machine** spent (the `machine` column), because
  every project on a machine spends from the one Higgsfield account its CLI is signed into
  (`spentWithin` in `worker/lib/project.mjs`). A job over the ceiling is held (`state.held`, shown
  on the Queue page), never failed.
- **Generations run in parallel, up to the account's limit, machine-wide.**
  `maxConcurrentGenerations` in `10_PANEL/worker/config.json` (8, Higgsfield's Ultra-plan limit)
  caps how many run at once across every project. Each running generation holds a slot file in
  `.generate-slots/` whose note reserves its credits until its ledger row is written, and the
  spend ceiling counts those reservations as spent. `.generate.lock` at the repo root is held
  only while a worker checks the ceiling and takes a slot, so two projects can never both reserve
  the same remaining room. API generations have
  their own cap (`api.maxConcurrentGenerations`) and slot files. A job Higgsfield refuses for being
  over its parallel limit is held and
  tried again, never failed. A stop lets running generations finish; it only stops new ones.
- **Every machine runs its own workers; each record belongs to one machine.** The panel and the
  worker stamp `machine` (the host name, or `SHM_MACHINE`) on every request, decision, index op
  and queued job, and a worker acts only on its own machine's (`worker/lib/machine.mjs`): approving
  or discarding a batch belongs to the machine that submitted it, a studio session to the machine
  that started it, a Review decision to the machine that generated the take. So a batch approved on
  two machines is queued once. A record with no `machine` that was never processed came from a panel
  older than this and is skipped with a message, never guessed at. Worker state is one file per
  machine, `queue/state.<machine>.json` (the old `state.json` only seeds a machine's first start);
  the panel reads them all. Before writing a project's registries a worker checks git for
  unpulled changes to that index and, if there are some, holds with "pull first"
  (`worker/lib/git-guard.mjs`). Two machines numbering the same kind within a minute, both
  unpushed, can still clash — the validator reports it; push after each work session.
- **Never more than one panel server, and never more than one worker per project, on a machine.**
  The panel takes `.panel.lock` at the repo root when its server starts (`lib/panel-lock.ts`,
  from `instrumentation.ts`); a second `npm run up` or `npm run dev` stops at once and says which
  pid holds it. Each project's worker holds `queue/worker.lock`; a live pid holds its lock however
  long since its heartbeat (a sleeping laptop is not a dead worker), so a second worker for the
  same project refuses to start, and one that finds its lock taken starts nothing more and exits.
  Five Shahnameh workers after five sleeps once generated every job of a batch five times
  (2026-12-06). Before starting a server, check for one already running and use or stop it;
  never start a second on another port. A job id is also sent to Higgsfield at most once (the API
  may resend an unanswered submission, only with the same idempotency key and body, which cannot
  buy it twice).
- **A worker refuses to start** if its machine's `queue/state.<machine>.json` is corrupt, or if
  that file does not exist yet and neither does a sound `queue/state.json` to seed it from, while
  the queue, review log, job requests or index ops have history — starting would replay them and
  spend again, so restore the state files from git first. It also refuses if `SHM_HIGGSFIELD_JS` names a file that
  does not exist, rather than falling back to the real CLI.

## CLI or API

Two ways to generate. **CLI** (the default): the account the Higgsfield CLI is signed into, plan
credits. **API**: the key `HF_API_KEY` / `HF_API_SECRET` in `10_PANEL/.env.local`, US dollars from
a prepaid balance. Code: `10_PANEL/worker/lib/providers/`. Surface, setup and what is still
unverified: `docs/reference/HIGGSFIELD-API.md`. The hard rules above apply to both.

- **The switch belongs to the machine, the stamp to the record.** The sidebar switch (owner only)
  writes `.provider.json` at the repo root, untracked; missing means `cli`. The panel stamps
  `provider` on every request and decision it writes, and **the worker never reads the switch**:
  a job runs with the stamp of what caused it (an approval uses the provider its batch or studio
  session was priced on). No stamp means `cli`; an unknown value is refused, never defaulted.
- **Credits and dollars are never mixed**: never added, compared or shown as each other. In
  `JOB_LEDGER.csv` an API row has `provider` `api` and `cost_usd`, with `cost` blank. Ceilings,
  slots and spend windows are counted per provider; the API window counts **every machine's**
  rows, since one key spends one balance.
- **A null limit holds everything.** `api.perJobCostCeilingUsd` and `api.costCeilingUsd` in
  `worker/config.json` start as `null`: API batches price and nothing generates until both are
  positive numbers. Only Hamed or the user chooses them.
- **`<project>/00_PROJECT/queue/api/`** (untracked) holds each API submission's endpoint, body and
  idempotency key until its ledger row is written, plus the upload cache. **Never delete or edit a
  `<jobId>.json` there**: it is what stops a crash from buying the same job twice. The one
  exception is a record the worker reports as damaged, and only after checking the Higgsfield
  console. A job with a record may already be bought, so it resumes even over a ceiling and cannot
  be cancelled.
- **The API has its own catalogue**, the committed `worker/API_CATALOG.json`, built by
  `10_PANEL/scripts/build-api-catalog.mjs`. A model it lacks is refused ("switch to CLI"), never
  swapped. Seedance 2.5 reaches 4k
  on both. A final is 1080p (`videoFinalResolution`) unless 4k is chosen for it. Its 480p drafts are real Higgsfield drafts (`draft: true`), finished as
  themselves within seven days; API takes from before 2026-12-28 were ordinary 480p and are not.
- **An API upscale is the one API job that is not Higgsfield's**: it goes to BytePlus
  (`worker/lib/providers/mediakit.mjs`, chosen by `providerForJob`). It is stamped `api` all the same,
  so the dollar ceilings, slots, ledger and `queue/api/` records above cover it; its ledger `engine` is
  `byteplus`. For tests use `scripts/stub-mediakit.mjs` through `SHM_BYTEPLUS_API_BASE`.
- **Never call the real API to test.** Use `scripts/stub-api.mjs` through
  `SHM_HIGGSFIELD_API_BASE` (loopback only); a sandbox (`SHM_HIGGSFIELD_JS` set) without it is
  blocked. The key is never printed, logged, committed or asked for in chat.

## Login and roles

Login is off unless `10_PANEL/.env.local` sets `SHM_AUTH=on` (with `DATABASE_URL` and
`BETTER_AUTH_SECRET`; see `10_PANEL/README.md`, "Login and database"). Off, the panel is the single
local owner and writes every record exactly as before. A blocks project (Persimmon Dreams) needs
login on. The database (Postgres via Drizzle, `10_PANEL/lib/db/schema.ts`) holds only accounts,
sequences and blocks, generation numbers, prompt versions, review rounds, notes and the activity
log; project data stays in the files, and the worker is still the only writer of registries.

- **Roles** (`10_PANEL/lib/access/capabilities.ts`, one table): **owner** (Hamed: everything,
  accounts, activity log, learnings), **production** (all production work, including spending
  within the ceiling), **director** (review room: sees only what was sent, notes, Approve / Request
  Revision, asset approval) and **supervisor** (review room: continuity notes only). Every Server
  Action and route checks its capability (`gate` / `requireCan` in `10_PANEL/lib/actor.ts`);
  hiding a button is never the check.
- The director and supervisor never get a file path: they see media only through
  `api/review-media/<submission>` and `api/asset-review-media/<review>`.
- Accounts are made on `/admin/users` (owner) or with `npm run auth:add-user`. There is no sign-up.

## Files dropped in the root

Hamed drops images in the repo root. That is the intake, and it is the whole ask: **categorize
them, file them into the right project, and have them show up on the References page.** Don't
leave them in the root, don't park them in `99_INBOX/` and call it done, and don't hand back a
list of what he should click.

1. **Which project?** Ask if the pictures don't say. One session's drop never spans two projects.
2. **Look at every image** before naming it. The filename is a guess; the picture is the fact.
3. **Decide kind, name, role and descriptor** per `docs/INDEXING.md`. Family word first in a
   slug when the thing will have siblings (`STUDIO-CONTROL-ROOM`, `STUDIO-VOCAL-BOOTH`).
4. **Ask about anything that would burn a number.** Two entities or one with two looks? PRP or
   FX? A wrong guess is permanent — numbers are never reused — and one question costs nothing.
5. **File it through the worker.** Move the images to `09_OUTPUT/_uploads/<op-id>/` as `u1`, `u2`
   …, append one `add` op to that project's `00_PROJECT/review/INDEX_OPS.jsonl`
   (`{id, ts, reviewer, type:"add", uploads:[…]}`, each upload
   `{id, file, originalName, mode:"new"|"variant", kind, name, description, role, descriptor}`),
   and let the running worker apply it. `worker/lib/promote.mjs` `checkUploads` is the contract.
6. **Confirm it landed**: `INDEX_OPS_RESULTS.jsonl` says `ok`, and the IDs are on the References
   page. Report the IDs, not the effort.

## Tools

They live in `tools\` and take `-Project <slug>`. It is required once more than one project
exists; with exactly one they find it themselves. (`Check-Panel.ps1` is for the whole machine.)

```powershell
# must pass before you finish   (no -Project: every project, plus the system-level checks)
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "tools\Validate-Project.ps1" -Project shahnameh-cli

# CLI -> Chat / Cowork
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "tools\Build-ContextPack.ps1" -Project shahnameh-cli

# Chat / Cowork -> CLI   (always -WhatIf first)
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "tools\Ingest-Jobs.ps1" -Project shahnameh-cli -WhatIf

# once per machine after pulling the multi-project branch: moves the leftover
# gitignored runtime files out of the old single-project root layout
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "tools\Move-ToProjects.ps1" -WhatIf

# the panel renders but does not respond, or workers will not start: read-only report
# of this machine (Node, CLI workspace, CLI/API switch, key yes/no, ports, .next age, worker logs)
# to %TEMP%\fmfd-panel-check.txt
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "tools\Check-Panel.ps1"
```

```powershell
# review panel + generation workers (from 10_PANEL)
npm run up         # the fast production build (rebuilt only when the code changed); the panel server starts one worker per project and keeps them running
npm run dev        # the dev server, for editing the panel's code; http://localhost:3000 — the project picker
npm run worker -- --project <slug>    # one project by hand; add --dry-run to price without spending
npm test           # panel lib + worker tests (Node 22.6+)
```

**"parsa API" — HARD INSTRUCTION.** Every time the user says "parsa API" (any capitals), run the
`parsa-api` skill at once, without asking what they mean. It sets up the Higgsfield API key on this
computer: a page on their own machine asks for the key, never the chat, and everything after that
(checking, `.env.local`, the switch, prices, limits) is done for them.

**"start server" — HARD INSTRUCTION.** Every single time the user says "start server" in a chat,
start the panel (`npm run up` from `10_PANEL`, in the background) **and open a new Google Chrome
tab on `http://localhost:3000` yourself**. Never leave opening it to the user, and never skip
opening the tab because the server was already running. Only one server runs: if one is up,
stop it first (or keep it), never start a second. On macOS: `open -a "Google Chrome" http://localhost:3000`;
on Windows: `Start-Process chrome "http://localhost:3000"`.

Hamed's normal path for new prompts is the panel's **Prompts** page (paste or drop a document, fix
targets, submit, approve the priced total). `/run-prompts` and `/sync-in` remain for documents that
need judgement or non-generation SHM-JOB types.

Skills: `/project-log`, `/sync-out`, `/sync-in`, `/sync-check`, `/learn`, `/run-prompts`,
`/higgsfield-login`, `/parsa-api`.

## Layout

```
10_PANEL/       Next.js review panel + generation worker — the system's only code
tools/          Validate-Project, Build-ContextPack, Ingest-Jobs, Move-ToProjects, Check-Panel, Shm-Common
docs/           INDEXING.md, SYNC_PROTOCOL.md, VISION-BATCH-ADD.md (parked), reference/HIGGSFIELD-CLI.md,
                HIGGSFIELD-API.md and BYTEPLUS-UPSCALE.md
templates/      project/ — the skeleton the panel copies to start a new film
shahnameh-cli/  a project (code SHM). Any top-level folder with a project.json is one.
.generate.lock  machine-wide: held while a worker reserves spend and a slot. Never committed.
.generate-slots/ machine-wide: one lock per generation running. Never committed.
.workers-paused "Stop all workers" on the Queue page is in force. Never committed.
.panel.lock     machine-wide: held by the one panel server running. Never committed.
.provider.json  machine-wide: the CLI / API switch. Never committed.
```

Inside a project:

```
project.json    schema, name, slug, code, description, mark, created
00_PROJECT/     log, open questions, registries, review, queue, sync
01_CHARACTERS/  CHR      02_GROUPS/    GRP      03_LOCATIONS/  LOC
04_PROPS/       PRP VEH  05_CREATURES/ CRT      06_COSTUMES/   COS
07_EPISODES/    EP SQ SC SH             08_REFERENCE/ REF FX     10_VOICES/ VOX (recordings)
09_OUTPUT/      renders; _staging, _drafts, _rejected, _discarded, _uploads and _archive are working space
99_INBOX/       unindexed drop zone
```

Any path segment starting with `_` is working space and is ignored by the validator.

## Git

Remote: `https://github.com/Hamed1920/shahnameh-cli.git` — **the system and every project: code,
metadata and assets**, so another machine can clone it and work. Anyone who can see the repo can
download every render.

- **Media goes through Git LFS** (`.gitattributes`). Never commit an image or video as a plain
  blob. `git lfs install` once per machine, or pushes send pointers without the media.
- `.gitignore` is still an allowlist (`/*` deny, then re-include) so a stray root file stays out
  until opted in. Do not convert it to a denylist. A new top-level folder must be added to it —
  including a new project, which adds its own line (`!/<slug>/`), written by the panel when it
  creates the project.
- **Every machine works; the only difference is the Higgsfield account its CLI is signed into**
  (and, where the switch says API, the key in its `.env.local`).
  The panel's server starts one worker per project on every machine and keeps them running
  (`lib/worker-supervisor.ts`); see "Every machine runs its own workers" above for why two machines
  never act on the same thing. The state files (`queue/state.<machine>.json`) are tracked on
  purpose: without them a worker would replay every past decision and spend credits. Set
  `SHM_WORKER=off` in `10_PANEL/.env.local` only on a machine that must never price or generate.
  Pull before starting the panel; commit and push after stopping the workers: **Stop all workers** on the Queue page, then wait until it says
  "All workers stopped" (each finishes the job in hand first). Without the panel running, create
  each project's `queue/worker.stop` instead. Don't drop a `worker.stop` while the panel runs and
  expect it to stick unless it is the Queue page's: the supervisor restarts a worker on new code.
  The panel can run anywhere, since JSONL is append-only and union-merged.
- **Author is Parsa Mansouri alone.** Every commit is authored and committed by
  `Parsa Mansouri <parsaxavier@gmail.com>` (the repo's local `user.name` / `user.email`), with no
  trailer. Commits before 2026-09-26 carry Hamed as author; they are not rewritten.

  **No AI co-author, ever.** No `Co-Authored-By: Claude`, no "Generated with Claude Code" line,
  no Claude or Anthropic attribution of any kind, in the commit message or the PR body.
- **"commit" is an instruction, not a question.** When the user says "commit" in a Claude chat,
  stage and commit the working tree right then. Don't ask first.
- **Always sync, never just commit.** A commit that only sits on this machine isn't done. After
  committing, pull (`git pull --rebase`) and push, so the other machine can clone the work.
  Media pushes through LFS, so give the upload time to finish and confirm it did.
- Verify before pushing: `git add -A --dry-run` lists nothing from `node_modules`, `.next` or
  `.env`, and after staging `git lfs ls-files` lists every media file.

## Environment

Windows 11, PowerShell 5.1, Node 24 LTS (22.6 at the least), Git 2.55.

- **The Higgsfield CLI needs a workspace chosen, once per machine** (CLI 1.1.26+): without it every
  `generate` and `cost` call fails with "No workspace selected". `higgsfield workspace list`, then
  `higgsfield workspace set <id>` for the workspace with the credits. The worker holds jobs and says
  so on the Queue and Prompts pages when it is missing.
- Open the panel at `http://localhost:3000`. Next's dev server blocks its own scripts for other
  addresses (a network IP), and the page then renders but never responds. `127.0.0.1` is allowed
  in `next.config.ts`.

- PowerShell scripts are **ASCII-only on purpose** — PS 5.1 reads BOM-less `.ps1` as ANSI, so
  non-ASCII characters corrupt silently.
- **Never write JSON with PowerShell's `Set-Content -Encoding utf8`** — PS 5.1 emits a BOM and
  Node refuses to parse it. Use `[System.IO.File]::WriteAllText` with `UTF8Encoding($false)`.
- If `npm` fails with "running scripts is disabled", use `npm.cmd` or
  `Set-ExecutionPolicy -Scope CurrentUser RemoteSigned`.
