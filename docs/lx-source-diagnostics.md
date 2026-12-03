# Diagnosing LX Music sources

The production player, Emby gateway, and archive worker share
[resolveMusicUrl](../src/lib/music-url/resolve.ts). It reads the configured
direct API URL or parses the script for literal settings, then builds the HTTP
request in XMusic. When a direct `/music/url` endpoint returns HTTP 410,
non-script settings end attempts immediately and wait 60 seconds before
retrying the same configuration. When a configured LX script URL
(`/script/lxmusic` or `.js`) returns HTTP 410 on `/music/url`, each process
(Web and Worker independently) falls back to the isolated LX script runner
([script-runner.ts](../src/lib/music-url/script-runner.ts) +
[lx-source-runner.mjs](../scripts/lx-source-runner.mjs)): it spawns a Node 24
`--permission --max-old-space-size=96` subprocess with an empty environment
(`env: {}`), lazily initializes `/lx/init` once per process (shared across
in-flight concurrent requests), proxies only allowlisted same-origin requests
(`GET /script/lxmusic`, `POST /lx/init`, `POST /lx/url`), reuses the warm
session, and rebuilds once on session/process failure. It reuses the
downloaded script text from `readLxSourceConfig` on cold start.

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
expected host. The probe checks 4 KiB audio ranges starting at offsets 0
and 65,536. Both requests must return HTTP 206 with the requested start
offset in `Content-Range`.

For playback acceptance, supply at least two distinct `--songmid` values
with `--verify-tracks` and set `--media-host` to the expected music CDN.
The probe rejects the known purchase notice. It also rejects a reused media
path or matching audio samples across different songs. HTTP 200 and 206
alone can be returned for the provider's purchase notice.

Use `--songmid` more than once to resolve different tracks in one script
instance. Use `--repeat 3` to make three sequential requests in that
instance, cycling through the supplied tracks. Use `--idle-ms 6500` to
delay the first track request after the script reports that it is ready, and
`--between-ms 3000` to pause between consecutive track requests. Add `--trace`
to record sanitized LX callback lifecycle events (`lx_event`), timer
registrations (`lx_timer`), and `lx.utils` primitive calls (`lx_util`,
`lx_util_summary`). A `resolve_start` event marks the start of each track
request.

The configured source called `/lx/init` once before the first track request.
After the 6.5-second idle interval, three URL requests across two songs used
the same initialized instance. A new script instance called `/lx/init` again.
Two independent probe instances also ran concurrently. Each completed one
initialization and two URL requests, all with HTTP 200.
This measures short-term reuse within one instance. Session expiry and sharing
across processes remain unverified.

The probe implements the LX Desktop `lx` preload callbacks inside a
read-only container with networking disabled. Its host process downloads the
configured source and forwards a bounded set of HTTPS requests to the configured
origin. The current adapter supports `GET /script/lxmusic`,
`POST /lx/init`, and `POST /lx/url`. The file is excluded from
the production Docker build context.

## Compare direct initialization and UA

Run the key-only control from the repository root. It sends an empty JSON
object and the configured `x-api-key` to the same origin. It runs without Docker
and does not load the script.

```sh
node --env-file=.env scripts/probe-lx-source.mjs --server-init
```

Keep the song, quality, and source fixed across the baseline and both LX Desktop
controls. Each `--compare-ua` value switches a single route to Node's default UA
and leaves the script-generated request body intact.

```sh
node --env-file=.env scripts/probe-lx-source.mjs --songmid '<QQ song MID>' --quality 320k --compare-ua init
node --env-file=.env scripts/probe-lx-source.mjs --songmid '<QQ song MID>' --quality 320k --compare-ua url
```

On 2026-12-03, the configured source returned HTTP 426 from the key-only
`/lx/init` control with “音源脚本协议版本过低，请更新脚本”. The legacy
`/music/url` returned HTTP 410. The baseline probe and both UA controls
returned HTTP 206 for both sample ranges. Subsequent checks showed that
different songs returned the same 7.128-second purchase notice, so the
earlier runs did not establish successful song playback.

A traced probe (`--repeat 2 --between-ms 3000 --trace`) further showed:
- The script registers `lx.on('request')`, calls `GET /script/lxmusic` with
  `checkUpdate` and `key` query keys (31-byte JSON response), then calls
  `POST /lx/init` once before `lx.send('inited')` with `kg`/`kw`/`tx`/`wy`.
- Neither `/lx/init` nor `/lx/url` sets cookies (`hasSetCookie: false`) or
  registers `setInterval`/`setTimeout` background keepalive timers.
- The script calls `lx.utils.crypto.randomBytes(16)` (once before `/lx/init`
  and once before each `/lx/url`) and `lx.utils.crypto.md5` (once before
  `/lx/init`), while its payload encryption/signing and response decryption run
  inside the obfuscated script body rather than `lx.utils.crypto.aesEncrypt` or
  `rsaEncrypt`.
- Both `/lx/init` and `/lx/url` exchange custom, non-plaintext envelope fields
  without an `x-api-key` header. The direct control establishes no session, so
  independent static-HTTP server resolution, session lifetime, and expiration
  handling remain unverified.

## Use the logs to update XMusic

1. Compare the probe's request order, method, path, status, latency, and header
   names with the production resolver. The probe prints one JSON event per line.
   Payload summaries contain only allowlisted field names, value types, and
   lengths. Query strings, payload values, header values, API keys, and full
   media URLs are omitted.
2. A successful probe with a production HTTP 410 means the configured script
   can still resolve the sample through its own session endpoints. For example,
   the tested source returned 200 from `/lx/init` and `/lx/url`,
   while the direct `/music/url` endpoint returned 410. The probe records
   the difference for diagnosis. Production restoration requires a supported
   direct endpoint or a protocol specification suitable for a static adapter.
3. Implement supported requests in the shared resolver with explicit fields.
   Once independent resolution is verified, initialize on first actual use and
   share in-flight initialization within each process. Use observed expiry
   behavior to define session replacement. Add a sanitized request/response
   fixture for the changed contract and run `npm test`.
4. On `music.dev.07340.com`, play an uncached QQ track in an Emby-compatible
   third-party player and seek forward. Confirm the audio request returned
   playable data for the new position and that playback resumed. Run the
   Worker archive flow for an uncached QQ track and check that the job finishes
   and the archived file is playable.

The local callback implementation follows
[LX Desktop's user API preload](https://github.com/lyswhut/lx-music-desktop/blob/master/src/main/modules/userApi/renderer/preload.js).
