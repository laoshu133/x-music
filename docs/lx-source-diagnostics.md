# Diagnosing LX Music sources

The production player, Emby gateway, and archive worker share
[resolveMusicUrl](../src/lib/music-url/resolve.ts). It reads the configured
direct API URL or parses the script for literal settings, then builds the HTTP
request in XMusic. An HTTP 410 ends attempts against that endpoint immediately.
Each process waits 60 seconds before trying the same configuration again, and
the Emby audio handler can continue to its WebDAV and upstream Emby fallbacks.

## Run the local probe

Run this from the repository root with Node.js 24 and Docker. Keep the
LX_MUSIC_SOURCE_SCRIPT value in your local .env, or pass it through the
environment. Use the QQ song MID from the failure you are investigating.

```sh
node --env-file=.env scripts/probe-lx-source.mjs \
  --songmid '<QQ song MID>' \
  --quality 320k | tee /tmp/xmusic-lx-probe.jsonl
```

Use `--song-id` if the source needs QQ's numeric ID. Supply
`--image x-music-app:latest` to reuse a local XMusic image.
To verify the returned CDN URL, supply `--media-host` with the
expected host. The probe then requests the first 4 KiB and checks for an audio
response with HTTP 206.

The probe implements the LX Desktop `lx` preload callbacks inside a
read-only container with networking disabled. Its host process downloads the
configured source and forwards a bounded set of HTTPS requests to the configured
origin. The current adapter supports `GET /script/lxmusic`,
`POST /lx/init`, and `POST /lx/url`. The file is excluded from
the production Docker build context.

## Use the logs to update XMusic

1. Compare the probe's request order, method, path, status, latency, and header
   names with the production resolver. The probe prints one JSON event per line.
   Query strings, request bodies, response bodies, header values, API keys,
   and full media URLs are omitted.
2. A successful probe with a production HTTP 410 means the configured script
   can still resolve the sample through its own session endpoints. For example,
   the tested source returned 200 from `/lx/init` and `/lx/url`,
   while the direct `/music/url` endpoint returned 410. The probe records
   the difference for diagnosis. Production restoration requires a supported
   direct endpoint or a protocol specification suitable for a static adapter.
3. Implement supported requests in the shared resolver with explicit fields.
   Add a sanitized request/response fixture for the changed contract, then run
   `npm test` and verify real playback, seeking, and archive behavior before
   releasing the change.

The local callback implementation follows
[LX Desktop's user API preload](https://github.com/lyswhut/lx-music-desktop/blob/master/src/main/modules/userApi/renderer/preload.js).
