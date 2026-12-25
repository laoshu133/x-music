# XMusic

XMusic is a private music server with **OpenSubsonic and Emby** endpoints. Browse local albums and search QQ Music from the same player. Both protocols use one server address and one player password per account.

The app is for personal/private deployment. It is not designed as a public multi-user music service.

See the [protocol adapter design and compatibility checklist](docs/protocol-adapters.md) for routing, service boundaries and client verification.

## Core Features

- [OpenSubsonic / Subsonic 1.16.1](docs/subsonic.md) for TrackFerry, Symfonium, Amperfy, Feishin and DSub. Sync local files, search live QQ results, stream original files or MP3, manage playlists, star songs and scrobble plays.
- XMusic username/password registration and multi-device sessions. Each user binds an independent QQ Music authorization by QR code, mobile authorization, or pasted y.qq.com Cookie.
- Emby-compatible music gateway for existing clients. XMusic exposes authentication, user views, a virtual music library, merged songs/albums/playlists/genres, favorites, most-played and recently-played lists, artwork routes, lyrics/subtitle routes, and QQ virtual audio playback from the service root.
- Both protocols expose the local library, the current user’s WebDAV archives and QQ Music search results.
- Private playback cache. Uncached virtual songs use the QQ/LX resolver. Clients receive a redirect for plain audio or a decrypted stream for encrypted audio.
- With WebDAV configured, favorites and completed plays can trigger background downloads, tagging and uploads of music, lyrics and covers.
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

The maintenance command `npm run ops:replay-failed-webdav-syncs` previews
failed uploads by default. Pass `-- --apply` to enqueue retries. Use
`npm run diagnostics:lx-source -- --help` or `npm run diagnostics:lx-desktop -- --help`
to see the probe options.

## Docker Compose

```bash
cp .env.example .env
docker compose up --build
```

Compose starts four services:

- `web`: Next.js UI, APIs, and Emby / Subsonic gateways on port `8098`.
- `worker`: SQLite job poller for cache, tagging, cleanup and WebDAV uploads.
- `lx-obscura`: isolated Obscura 0.2.9 (`no-render`) sidecar container (`network_mode: none`, `read_only: true`, nonroot) that runs configured LX source scripts, communicating with `web` and `worker` over the shared `/run/lx/runner.sock` Unix socket volume (`lx-runner`). Compose uses the GHCR image by default.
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
The same-origin `/@player` proxy is available without an XMusic session.
For signed-in users, `/@player/auto-init` connects ampcast to OpenSubsonic.
Use `/@player/auto-init?service=emby` with an active QQ authorization to connect over Emby. See [ampcast setup and account switching](docs/ampcast.md). Anonymous visitors
can configure the regular player manually.
You can still open the player directly from the host at:

```text
http://localhost:8000
```

The standalone output of `npm run build` excludes local environment files and the data directory. Provide runtime settings separately and mount persistent data for both web and worker processes.

## WebDAV storage

Set a writable directory such as `https://user:password@host/dav/music` in your account settings. URL-encode special characters in credentials. Both web and worker containers need access. WebDAV is the only external storage option.

XMusic indexes its own uploads by account and relative path. Both player protocols can read these files after local cache eviction. Arbitrary files already on the server are not scanned. Keep the same directory layout when moving storage.

Leave the field empty to disable remote storage. Existing files remain in place. The local cache and QQ Music playback still work.

Web and Worker share the application data directory:

```text
data/
  app.sqlite        # SQLite database
  staging/          # incomplete transfer files
  inbox/            # completed raw downloads awaiting tagging
  music/            # final tagged music library
```

## Subsonic Gateway

1. In the XMusic dashboard copy the server root, username and player password. Use HTTPS for remote access.
2. Select Subsonic in your client. Enter the root URL, for example `https://music.example.com`. Clients append `/rest` themselves.
3. Choose token authentication. TrackFerry generates a salt and token from the shared player password. No separate API key is needed.
4. Sync the library to enumerate local files. Enter a search term to include QQ Music. Keep QQ authorization current for virtual playback.

The Docker image includes FFmpeg for on-demand local MP3 conversion. For native development, install FFmpeg with libmp3lame on PATH. See [protocol coverage and diagnostics](docs/subsonic.md).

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
- Password: the separate player password shared with Subsonic, editable in account settings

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

- Next.js serves the UI, API routes, and Emby and Subsonic gateways.
- The worker handles queued jobs using SQLite-backed job rows. See [task operations and recovery](docs/task-operations.md).
- QQ Music private APIs are used conservatively and must be treated as unstable.
- With the Obscura socket configured, script sources go directly to the isolated runner. Direct API sources retain their configured authentication. See [source diagnostics](docs/lx-source-diagnostics.md).
- XMusic manages player authentication locally. WebDAV credentials are stored per user and masked in settings responses.
- `user_id` is the ownership key for sessions, favorites, history, mappings, and user jobs. QQ UIN is retained only in each user's QQ authorization and QQ protocol calls.
- QQ authorization expiry does not sign the XMusic user out. Personal music and Emby features return `QQ_AUTH_REQUIRED` until that user refreshes authorization.

## Current Risks

- Real end-to-end playback and cache reuse depend on a working `LX_MUSIC_SOURCE_SCRIPT`.
- Archived playback requires access to the configured WebDAV directory. Seeking depends on HTTP Range support.
- Existing ampcast sessions may keep using legacy IDs until the client refreshes its library view.
