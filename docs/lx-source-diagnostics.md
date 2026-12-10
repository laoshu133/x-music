# Diagnosing LX Music sources

The production player, Emby gateway, and archive worker share
[resolveMusicUrl](../src/lib/music-url/resolve.ts). It reads the configured
direct API URL or parses the script for literal settings, then builds the HTTP
request in XMusic. When a direct `/music/url` setting returns HTTP 410,
attempts end immediately and wait 60 seconds before retrying the same
configuration. For a configured LX script URL (`/script/lxmusic` or `.js`),
HTTP 404 or 410 from the legacy endpoint switches that process to the script
runner. Subsequent requests reuse the downloaded script and the initialized
session. Web and Worker initialize lazily and manage separate sessions.

The Compose stack runs Obscura 0.2.9 `no-render` in a dedicated nonroot
container with no network and a read-only root filesystem. Web and Worker
connect over `/run/lx/runner.sock` and relay only the allowlisted same-origin
script requests. The relay preserves the source script's User-Agent and
blocks redirects. A configured socket selects Obscura. Standalone installs
without `LX_SCRIPT_RUNNER_SOCKET` use the existing Node 24 permission-limited
runner. See [Dockerfile.lx-obscura](../Dockerfile.lx-obscura) and the
[Compose service](../docker-compose.yml).

Check `docker compose ps lx-obscura web worker` and look for
`music_url_script_runner_fallback` and `music_url_script_resolved` in the Web
and Worker logs. The success event records the runner and media hostname.
The resolver rejects the provider's known notice and upgrades HTTP URLs for
`aqqmusic.tc.qq.com` and `wx.music.tc.qq.com` to HTTPS. Use the distinct-track
checks below when validating a source update.

## LX Desktop runtime comparison

LX Desktop 2.12.7 runs the user script in the main world of an Electron
renderer with context isolation enabled and Node integration disabled.
The renderer supplies the native Chromium DOM. The `lx` API comes from the
preload through Electron's context bridge. See the [window configuration](https://github.com/lyswhut/lx-music-desktop/blob/v2.12.7/src/main/modules/userApi/main.ts#L63)
and the [preload](https://github.com/lyswhut/lx-music-desktop/blob/v2.12.7/src/main/modules/userApi/renderer/preload.js#L172).

Use the installed LX Desktop as the reference for sources that depend on
the browser environment. The XMusic VM runner and the Docker probe exercise
the `lx` callback contract. The script sees `process`, `require`, `__dirname`,
`Deno`, `Bun`, and `document` as undefined there. Both paths bind the request
handler and network callbacks to their registered receivers and require
an HTTP(S) media URL of at most 2,048 characters.

On 2026-12-10 the configured source initialized successfully in the Docker
probe. Both 320k requests for `003j8LMm293ttj` and `000vRmU843tv0b` received
HTTP 200 from `/lx/url` and resolved to the known purchase notice. The probe
classified both as `provider_purchase_notice`. The transport trace alone
cannot identify which runtime differences caused that response.

### Tooling for a local comparison

- Use Playwright's Electron automation to drive the installed LX Desktop and
  inspect its real renderer. Playwright labels this API experimental.
  [Playwright Electron API](https://playwright.dev/docs/api/class-electron)
- For a WebDriver-based setup, `@wdio/electron-service` can launch a packaged
  Electron application and select its matching ChromeDriver.
  [WebdriverIO Electron service](https://github.com/webdriverio/desktop-mobile/tree/main/packages/electron-service)
- Use jsdom or Happy DOM for trusted fixtures that need DOM APIs in Node.
  Both projects document limits on running untrusted scripts.
  [jsdom](https://github.com/jsdom/jsdom#executing-scripts) · [Happy DOM security](https://github.com/capricorn86/happy-dom/blob/master/SECURITY.md)

A separate Electron test app can reuse its native DOM and `contextBridge`
with a small `lx` fixture. For a playback baseline, use the installed LX
Desktop and compare the media for two tracks with the same source and quality.

The macOS [desktop probe](../scripts/probe-lx-desktop.mjs) uses the standalone
mode in `@wdio/electron-service`. It launches the installed app with a
temporary profile and checks its hidden source window. For each requested
track, it reports the media host, duration, known-notice match, and whether
the media path was reused across tracks. Use `--configured-source` to import
the exact script URL configured for XMusic into the temporary profile.
Compare the resulting script fingerprint with the Docker probe.

```sh
lx_wdio_dir=$(mktemp -d)
ELECTRON_SKIP_BINARY_DOWNLOAD=1 npm install --prefix "$lx_wdio_dir" \
  --save-exact @wdio/electron-service@10.4.1
node --env-file=.env scripts/probe-lx-desktop.mjs \
  --wdio-prefix "$lx_wdio_dir" --configured-source \
  --songmid 003j8LMm293ttj --songmid 000vRmU843tv0b \
  --kuwo-id 74462 --kuwo-id 562627810
```

On 2026-12-10, the saved Desktop profile selected v3 and got the 7.128-second
notice for all four requests. Importing the configured v4 into the temporary
LX Desktop profile returned two distinct songs from both QQ and Kuwo. Their
durations were about 230 and 139 seconds. The Docker VM probe returned the
purchase notice for the same v4 QQ samples.

### Matched v4 comparison

All three runs used the 35,112-byte v4 script with SHA-256 prefix
`71c171b7895dc1d3` at 320k. The native LX Desktop run returned audio of
230.17 and 139.15 seconds from QQ and Kuwo. The XMusic runner on the same Mac
returned the purchase notice for all four requests. The Docker VM probe
returned the same notice for both QQ samples. The Mac runner initialized
once, then sent four `/lx/url` requests. All provider responses returned HTTP
200. The Docker probe forwarded the script's HTTP user agent. Replacing it
with Node's default on either `/lx/init` or `/lx/url` reproduced the notice.
The captured v4 responses had neither `Set-Cookie` nor `Content-Encoding`.

A localhost fixture exercised the public `lx` API in both the Electron
source window and the runner. Electron exposed a DOM, Web Crypto and
`TextEncoder`. Its `lx` and `lx.EVENT_NAMES` objects were frozen. The VM
exposed a global `Buffer` and mutable `lx` objects. For the fixture's gzip
response, the Electron callback exposed 44 compressed bytes and the
`Content-Encoding` header. The runner callback exposed 277 decoded bytes
and filtered that header. The fixture also observed extra default request
headers from Node `fetch` and confirmed that the runner filters custom
request and response headers. These measurements describe the localhost
fixture. The native v4 transport and its relationship to the media response
still require independent measurement.

### Run the standalone Electron comparison

The standalone probe starts Electron 43.8.13 with a temporary profile,
a sandboxed renderer and an `lx` preload. It uses the same HTTP relay as the
Docker VM probe. The renderer sends its requests to the relay through IPC.

On macOS, install Electron in a temporary npm directory and run the offline
bridge fixture followed by the v4 playback check.

```sh
lx_electron_dir=$(mktemp -d)
npm install --prefix "$lx_electron_dir" --save-exact electron@43.8.13
node "$lx_electron_dir/node_modules/electron/install.js"
lx_electron_bin="$lx_electron_dir/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron"

node scripts/probe-lx-source.mjs --electron-bin "$lx_electron_bin" --electron-fixture --trace
node --env-file=.env scripts/probe-lx-source.mjs \
  --electron-bin "$lx_electron_bin" --songmid 003j8LMm293ttj --songmid 000vRmU843tv0b \
  --quality 320k --verify-tracks --allow-http-media \
  --media-host ws6.stream.qqmusic.qq.com --media-host aqqmusic.tc.qq.com
```

The offline fixture checks native DOM objects, frozen bridge objects, crypto,
buffer and compression utilities, and request callbacks. The v4 run returned
two distinct QQ media URLs and distinct audio samples. Both CDNs returned
HTTP 206 with audio at offsets 0 and 65,536. The source script and its API
requests still use HTTPS. `--allow-http-media` applies to playback verification
for the listed CDN hosts. Without it, the probe reports `http_media_url`.
The standalone Electron result narrows the difference to the execution host
or bridge. The probe still uses the same relay as the Node VM comparison.

### Run the probe as a Linux arm64 container

The probe image uses Debian slim and the Electron binary in two modes. The
parent runs the existing probe with Electron's bundled Node.js. The child
runs a sandboxed Chromium renderer with Ozone headless. The seccomp profile
derives from [Moby's default](https://github.com/moby/profiles/blob/main/seccomp/default.json)
and enables the namespace and chroot calls needed by Chromium in OrbStack.

```sh
lx_archive_dir=$(mktemp -d)
curl -fsSL \
  https://github.com/electron/electron/releases/download/v43.8.13/electron-v43.8.13-linux-arm64.zip \
  -o "$lx_archive_dir/electron-linux-arm64.zip"
docker build --platform linux/arm64 -f Dockerfile.lx-electron \
  --build-context "electron-archive=$lx_archive_dir" -t x-music-electron-probe:arm64 .
docker run --rm --network none --cap-drop ALL \
  --security-opt no-new-privileges \
  --security-opt "seccomp=$PWD/scripts/lx-electron-probe/seccomp.json" \
  x-music-electron-probe:arm64 --electron-fixture --trace
```

The build verifies the Electron archive against the SHA-256 checksum from the
pinned Electron npm package. For the live check, run with networking, pass
`LX_MUSIC_SOURCE_SCRIPT` as the sole source configuration, and use the two
MIDs and `--verify-tracks` from the macOS example. OrbStack returned media
from `aqqmusic.tc.qq.com` and `wx.music.tc.qq.com`, so include both, alongside
`ws6.stream.qqmusic.qq.com`, as expected CDN hosts. The v4 sandboxed headless
probe returned HTTP 206 audio at offsets 0 and 65,536 for both tracks with
distinct audio samples. The image is a one-shot probe and measured 849 MB
with `docker image inspect`.

### Lightweight engines on Linux arm64

These measurements use M4 OrbStack and the `DISK USAGE` and `CONTENT SIZE`
columns from `docker image ls`. Each probe image includes the components
needed to run its `lx` bridge. The official Obscura image alone measured
373 MB on disk and reported 103 MB of content.

| Probe image | Disk usage | Content size | Two-track v4 runs | Median first URL |
| --- | ---: | ---: | ---: | ---: |
| Electron 43.8.13 | 849 MB | 217 MB | 1 of 3 | — |
| Sparticuz Chromium 158.0.1 | 626 MB | 174 MB | 3 of 3 | 460 ms |
| Obscura 0.2.9 | 542 MB | 149 MB | 3 of 3 | 533 ms |
| Obscura 0.2.9 `no-render` | 379 MB | 99.5 MB | 3 of 3 | 477 ms |

The three lightweight probes used the same host-side HTTP relay and a fresh
container with `--network none` for each run. The timing starts after script
download and includes the container startup and upstream requests. Each
successful run resolved the same two 320k QQ tracks from v4 script fingerprint
`71c171b7895dc1d3`. It required distinct media paths and audio sample hashes,
an expected QQ CDN hostname, and four valid HTTP 206 responses. The Electron
control ran the relay inside its own container. In two runs the source
initialized and rejected both track requests.

Sparticuz uses Chromium's DOM and renderer sandbox. Obscura uses V8 with its
own DOM and a loopback CDP connection inside the container. The Obscura
prototype uses `fflate` for the bridge's compression utilities and works
without rendering or stealth enabled. Its isolation in this test comes from
the container, which runs as a nonroot user with all capabilities dropped
and `no-new-privileges`. These are local diagnostic results for the tested
v4 script and two tracks. See the [Sparticuz release](https://github.com/Sparticuz/chromium/releases/tag/v158.0.1)
and the [Obscura release](https://github.com/h4ckf0r0day/obscura/releases/tag/v0.2.9).

## Diagnose cross-platform matching

XMusic tries the original QQ ID first, then any supplied alternate IDs. If
those attempts fail, it searches Kuwo, Kugou, NetEase, and Migu in parallel
with the song title and singer. Each search uses the first page with a limit
of 25 and a shared 15-second deadline. Candidate selection and stable ranking
follow LX Desktop 2.12.7. XMusic stores the sorted matches in SQLite and uses
the same order when the cache is warm. `LX_MUSIC_SOURCE_ORDER` changes the
order for tied matches and supplied alternate IDs. The configured LX provider
handles audio URL resolution. Song metadata search uses the platform endpoints.

A purchase notice is rejected and cools down the affected platform for 60
seconds. Attempts on other platforms can continue. A retired direct endpoint
still uses the endpoint-wide handling described above.

Run the shared candidate search in a temporary test database to inspect the
ranked IDs and compare them with LX Desktop. The command prints song metadata
and candidate IDs.

```sh
node --import tsx --import ./tests/setup-env.mjs --input-type=module <<'JS'
import { getQQSongDetail } from './src/lib/qq/song.ts'
import { musicUrlCandidates } from './src/lib/music-url/candidates.ts'
import { desktopSearchSources } from './src/lib/music-url/platform-search.ts'

for (const id of ['003j8LMm293ttj', '000vRmU843tv0b']) {
  const song = await getQQSongDetail(id)
  for await (const candidate of musicUrlCandidates(song, [...desktopSearchSources])) {
    const { source, musicId, platformSong } = candidate
    console.log(JSON.stringify({ id, title: song.name, source, musicId, interval: platformSong?.interval }))
  }
}
JS
```

The 2026-12-03 local check ranked Kuwo `74462` first for 《花心》 and Kuwo
`562627810` first for 《卖水 (京腔摇滚版)》. The configured LX provider
returned its purchase notice during the 320k playback check. The IDs and
matching can be verified independently while the actual audio remains unavailable.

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
