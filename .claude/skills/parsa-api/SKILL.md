---
name: parsa-api
description: Set up the Higgsfield API key on this computer, start to finish - opens a local page that asks for the key, checks it, saves it in 10_PANEL/.env.local, turns the CLI/API switch to API, shows real prices and asks for the dollar limits. Use whenever the user says "parsa API" (any capitals), "/parsa-api", "set up the API", "add the API key", "change the API key", or "set the API spend limits".
---

# parsa API

Run it straight away; "parsa API" is the whole request. The person may not be technical: do every
step yourself and keep messages short. All commands run from `10_PANEL`. They need Node 22.6 or
newer and nothing installed. Nothing here generates or spends.

## 1. Is there a key already?

```
node scripts/api-setup.mjs --check
```

- `KEY  accepted`: say so. Unless they asked to change the key, skip to step 3.
- Anything else: step 2.

## 2. Ask for the key

Run this **in the background** (it waits up to 15 minutes for the person):

```
node scripts/api-setup.mjs
```

It opens a page in their browser. Tell them: paste the key ID and the secret there (from
https://console.higgsfield.ai) and press **Check and save**. If no page opened, give them the
address the command printed. Do not poll; continue when the command ends.

The script checks the key with Higgsfield, writes both lines to `.env.local` (keeping everything
else in it) and turns this computer's switch to API. The panel and the workers pick the key up by
themselves; no restart.

If it ends with `KEY  not saved`, say so and offer to open the page again.

## 3. Prices and limits

The command prints `PRICE` lines (real prices, free to ask) and a `LIMITS` line. Report the prices.

If the limits are **not set**, ask for two amounts in dollars, giving the prices as context: the
most one job may cost, and the most to spend in 24 hours. Never choose them yourself. Then:

```
node scripts/api-setup.mjs --limits <per job> <per 24 hours>
```

If they are already set, just state them. They live in `worker/config.json`, which is shared through
git, so after changing them say that "commit" shares them with the other computers.

## 4. Done

Say in one or two lines: key saved, switch on API, limits. If the panel is not running, say they can
type "start server".

## Never

- Never ask for the key in the chat, and never put it in a command, a file or a message. If someone
  pastes it in the chat anyway, do not repeat or use it: open the page (step 2) for them to paste it
  there, and tell them that key is now in the chat history, so making a new one in the console is safer.
- Never open, print or read back `.env.local`, and never fill in or read the page with browser tools.
- Never commit `.env.local`.
