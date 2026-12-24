# XMusic

XMusic (code: `x-music`) is a private QQ Music to Emby-compatible gateway. It lets Emby-compatible players, especially ampcast, browse and play QQ Music virtual content, with optional upstream Emby merge and sync.

The app is for personal/private deployment. It is not designed as a public multi-user music service.

## Core Features

- XMusic username/password registration and multi-device sessions. Each user binds an independent QQ Music authorization by QR code, mobile authorization, or pasted y.qq.com Cookie.
- Emby-compatible music gateway for ampcast and other clients. XMusic exposes authentication, user views, a virtual music library, merged songs/albums/playlists/genres, favorites, most-played and recently-played lists, artwork routes, lyrics/subtitle routes, and QQ virtual audio playback from the service root.
- Optional merged upstream Emby and QQ Music library views. Real Emby music items are proxied from the configured upstream server, while QQ playlists, albums, recommendations, top lists, favorites, and play history are expanded into virtual Emby-compatible items. Without upstream Emby, the local gateway still supports player login, browsing, and QQ virtual playback.
- Private local playback cache and archive pipeline. Non-encrypted QQ/LX audio URLs are returned to clients with a 302 redirect. Encrypted QQ audio is cached locally and decrypted as a stream. Playback completion and favorite actions enqueue archive jobs that transfer songs, lyrics, and covers into the local library.
- Metadata and library organization pipeline. Background workers handle archive downloads, tagging, lyric and cover collection, file organization, Emby-friendly sidecar generation, duplicate cleanup, and optional upstream Emby/WebDAV sync.
- Optional restricted upstream Emby account binding. When upstream Emby is configured, generated upstream users are limited to the music library, with channel access, remote control, and shared device control disabled.
- SQLite-backed persistence for accounts, tracks, cached files, jobs, play events, favorites, virtual items, remote mappings, and runtime settings.
- Management UI and APIs for login, connection information, runtime configuration, user administration, job status, health checks, and cache/job visibility.

## Development

```bash
cp .env.example .env
npm install
npm run dev
```

The default local development server is:

```text
http://localhost:3004
```

Run the worker in a second terminal when testing background jobs:

```bash
npm run worker
```

Useful checks:

```bash
npm run typecheck
npm test
```

The maintenance commands `npm run ops:cleanup-emby-duplicate-audio` and
`npm run ops:replay-failed-emby-syncs` preview changes by default. Use
`npm run diagnostics:lx-source -- --help` or `npm run diagnostics:lx-desktop -- --help`
to see the probe options.

## Docker Compose

```bash
cp .env.example .env
docker compose up --build
```

Compose starts four services:

- `web`: Next.js UI, APIs, and Emby gateway on port `8098`.
- `worker`: SQLite job poller for cache, tagging, resource/candidate cleanup, and Emby sync jobs.
- `lx-obscura`: isolated Obscura 0.2.9 (`no-render`) sidecar container (`network_mode: none`, `read_only: true`, nonroot) that runs LX source scripts when the legacy direct endpoint is retired, communicating with `web` and `worker` over the shared `/run/lx/runner.sock` Unix socket volume (`lx-runner`). Compose uses the GHCR image by default.
- `ampcast`: bundled ampcast web player on port `8000`, used by XMusic's same-origin `/@player` proxy.

To build and use the sidecar locally, run these commands from the project root.

```sh
docker build -t x-music-lx-obscura:local services/lx-obscura
LX_OBSCURA_IMAGE=x-music-lx-obscura:local docker compose up --build
```

The standalone build runs the bridge tests. To build another upstream release,
pass `OBSCURA_VERSION` and the release archive's architecture-specific
`OBSCURA_SHA256` as build arguments. See the [sidecar Dockerfile](services/lx-obscura/Dockerfile).

XMusic uses the internal player URL `http://ampcast:8000/` by default, so the
embedded player no longer depends on the public `https://ampcast.app/` service.
The same-origin `/@player` proxy is available without an XMusic session. The
`/@player/auto-init` entry applies the current account configuration when a
session exists, or redirects to the regular player for manual setup otherwise.
You can still open the player directly from the host at:

```text
http://localhost:8000
```

Emby itself is optional and is no longer started by this project. If you want
to merge or sync with an upstream Emby library, run Emby separately and save
that server URL in each user's account Emby config. The saved URL must be
reachable from the XMusic container. Use `host.docker.internal` for a
host-machine Emby service where supported, or a LAN/reverse-proxy address for
another machine.

For Emby sync jobs, configure the upstream Emby music library or WebDAV target
so it can see the same final organized music path layout produced under
XMusic's shared data directory.

Web and Worker share the application data directory:

```text
data/
  app.sqlite        # SQLite database
  staging/          # incomplete transfer files
  inbox/            # completed raw downloads awaiting tagging
  music/            # final tagged music library
```

## Emby Gateway

For local development, point ampcast or another Emby-compatible client at:

```text
http://localhost:3004
```

For Docker or production deployment, point clients at:

```text
http://localhost:8098
```

The service root is the Emby-compatible gateway. Emby-style paths such as
`/System/Info/Public`, `/Users/AuthenticateByName`, and `/Users/{id}/Items`
are handled directly from the root.

After registering an XMusic account and binding QQ, use the connection information shown in the UI:

- Username: the canonical XMusic username
- Password: the separate player password, editable in the account Emby config

Each user can also configure their own upstream Emby server URL, API key,
WebDAV storage DSN, and proxy timeout in the same account Emby config. These
values are stored per account, not in `.env`.

The exposed virtual music library uses `x-music-music`.

## Environment

Required:

- `LX_MUSIC_SOURCE_SCRIPT`: LX Music custom source script URL for playback URL resolution.

Optional:

- `LX_SCRIPT_RUNNER_SOCKET`: Unix domain socket path for the isolated `lx-obscura` runner (set to `/run/lx/runner.sock` in Docker Compose). When omitted in standalone installs, XMusic falls back to a local Node 24 `--permission` subprocess runner.
- `LX_OBSCURA_IMAGE`: optional Compose sidecar image override. The default is `ghcr.io/laoshu133/x-music-lx-obscura:0.2.9`.
- `LX_SCRIPT_RUNNER_ALLOWED_ROUTES`: optional comma-separated extra same-origin routes allowed through the LX script HTTP relay (for example `GET /lx/status, POST /lx/refresh`).
- `LX_MUSIC_SOURCE_ORDER`: optional comma/whitespace-separated platform priority list for cross-platform fallback matching (defaults to `kw`, `kg`, `wy`, `mg`).
- `X_MUSIC_SESSION_MAX_AGE_DAYS`: optional positive integer for Web login sessions, with a default of 90 days. Authenticated requests extend the database session, and API responses refresh the browser cookie.
- `DATABASE_URL`: SQLite database URL, default `file:./data/app.sqlite`.
- `MUSIC_DATA_DIR`: shared music data root, default `./data`.
- `PORT`: production/server port, default deployment value `8098`; local `npm run dev` uses `3004`.
- `AMPCAST_PORT`: optional host port for the bundled ampcast container in Docker Compose, default `8000`.
- `AMPCAST_URL`: optional ampcast upstream URL for XMusic's same-origin `/@player` proxy, default `http://ampcast:8000/`. Local npm development can use `http://127.0.0.1:8000/`.
- `X_MUSIC_REQUEST_LOGS`: request logging to stdout for Docker/Dokploy logs. `auto` enables logs in production and leaves local `next dev` to Next's built-in request output; set `true` to force-enable locally or `false` to reduce production log volume. URLs are logged with sensitive token-like query values redacted.
- `X_MUSIC_SECRET`: optional instance secret used to encrypt QQ and player credentials. If omitted, XMusic creates a persistent secret in the data directory.
- `WORKER_POLL_INTERVAL_MS`: idle worker polling interval, default `5000`.
- `WORKER_MAX_ATTEMPTS`: max job attempts before failure, default `3`.
- `TAGGING_WRITE_TAGS`: write supported file tags, default `true`.
- `TAGGING_FETCH_ONLINE_METADATA`: fetch QQ Music detail, lyrics, and cover metadata, default `true`.
- `TAGGING_ORGANIZE_FILES`: organize final files as `artist/album/artist - title.ext`, default `true`.
- `TAGGING_FETCH_TIMEOUT_MS`: network metadata/API timeout, default `5000`.
- `NEXT_PUBLIC_APP_NAME`: public UI label, default should be `XMusic`.
- `ANALYTICS_SCRIPT_CODE`: optional production-only analytics script tag. Set it to the complete `<script ...></script>` code provided by your analytics service.

## Architecture Notes

- Next.js serves the UI, API routes, and Emby-compatible gateway.
- The worker handles queued jobs using SQLite-backed job rows.
- QQ Music private APIs are used conservatively and must be treated as unstable.
- XMusic statically parses LX source settings and sends the configured HTTP requests; when a configured script URL's legacy endpoint returns HTTP 404/410, each process lazily switches to the isolated LX script runner (`lx-obscura` sidecar over UDS in Docker Compose, or Node 24 `--permission` subprocess locally) with same-origin allowlisted HTTP relay and cross-platform candidate matching (expired candidate cache records are pruned by the cleanup worker). See [Local LX source diagnostics](docs/lx-source-diagnostics.md) for architecture details and troubleshooting.
- Upstream Emby URL, API key, WebDAV DSN, and proxy timeout are per-user settings managed from the UI. Player-facing passwords and random revocable tokens are maintained locally by XMusic.
- `user_id` is the ownership key for sessions, favorites, history, mappings, and user jobs. QQ UIN is retained only in each user's QQ authorization and QQ protocol calls.
- QQ authorization expiry does not sign the XMusic user out. Personal music and Emby features return `QQ_AUTH_REQUIRED` until that user refreshes authorization.
- Generated QQ upstream Emby users are intentionally restricted to the music library only when upstream Emby is configured.

## Current Risks

- Real end-to-end playback and cache reuse depend on a working `LX_MUSIC_SOURCE_SCRIPT`.
- Emby scan/sync jobs require optional upstream Emby or WebDAV configuration and the upstream server to see the same final music path layout.
- Existing ampcast sessions may keep using legacy IDs until the client refreshes its library view.

## XiaoMusic 0.6.1

Set `back_conf_info.api_type` to `2` in XiaoMusic's plugins-config.json. Merge these fields into `lx_server_info` and replace the placeholders with the existing XMusic player credentials. Use HTTPS and omit the trailing slash.

```json
{
  "base_url": "https://<gateway>/api/lx",
  "x-user-name": "<Emby username>",
  "x-user-token": "<Emby player password>",
  "platforms": { "tx": "XMusic" },
  "box_play_platform": "tx",
  "auto_convert": false
}
```

The adapter also accepts HTTP Basic authentication. Search combines playable local tracks and QQ results. QQ playback requires active QQ authorization. Cache checks and URL requests return a single-track link valid for 30 minutes. Keep links private. Local files support byte ranges. Uncached QQ playback inherits Emby redirects or sequential server-side decryption. Playlist search and detail are supported. Personal LXServer playlist import is outside this adapter.
