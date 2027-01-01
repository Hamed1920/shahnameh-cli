# BytePlus upscaler: the Upscale button in API mode

Read from BytePlus's documentation on 2027-01-01. **Not yet run against the real service.** Code:
`10_PANEL/worker/lib/providers/mediakit.mjs`. It only enlarges a finished video; it never generates.

## Key

`BYTEPLUS_MEDIAKIT_API_KEY` in `10_PANEL/.env.local`. Make it in the BytePlus console:
[AI MediaKit > Settings](https://console.byteplus.com/vodpaas/region:vodpaas+ap-southeast-1/ai-mediakit/settings),
"Create API key". A key made in the ModelArk console works for ModelArk only. The worker and the panel
read the file again by themselves, so no restart is needed; reload the page. Never paste it into a chat.

## Calls

Base `https://mediakit.ap-southeast-1.bytepluses.com`, `Authorization: Bearer <key>`.

1. `POST /api/v1/tools-sync/request-media-upload-url`, then `PUT` the file to the address it gives. The
   upload is private and deleted after a day; the key is not sent there.
2. `POST /api/v1/tools/enhance-video` with `video_url` (`mediakit://...`), `tool_version`, `scene`,
   `resolution` or `resolution_limit`, and `client_token`. No `fps`: the video keeps its own.
3. `GET /api/v1/tasks/<id>` until `completed` or `failed`. The result's address lasts 24 hours.

The same `client_token` within 24 hours returns the first task, never a second one. The request is saved
in `queue/api/<jobId>.json` before it is sent. An unanswered one older than 23 hours is held for a
person to check in the console, never sent again.

## Price

BytePlus has no price call, so the price comes from its
[published list](https://docs.byteplus.com/en/docs/byteplus-vod/ai-mediakit-pricing):
minutes x $0.2066 x coefficient. Standard, up to 30 fps: 720p 1, 1080p 2, 2K 4, 4K 8. Twice that above
30 fps, four times above 60. Professional is ten times standard. 15 seconds to 4K at 24 fps: $0.41.
**If BytePlus changes its list, change `USD_PER_MINUTE` and `TIERS` in `mediakit.mjs`.**

Footage wider than 16:9 is sent with `resolution_limit`, so that its long side stays within 3840 and it is
not billed as 6K. Input can be up to 2K.

## Settings

`api.upscale` in `10_PANEL/worker/config.json`: `tool_version` (`standard` or `professional`) and `scene`
(`aigc` is the one for AI video).

## Not yet verified

- The real bill against the price shown.
- Whether the sound comes back. Review marks a copy that lost it.
- Whether AI MediaKit has to be switched on in the console before its key works.
