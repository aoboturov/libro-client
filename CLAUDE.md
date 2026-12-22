# libro-client

@CONTRIBUTING.md

Audiobook downloader and service for Libro.fm. Downloads audiobooks from the Libro.fm API, tracks local state, and supports both interactive CLI usage and automated service mode.

## Running locally

```bash
# Run CLI
bun run cli.ts <command>

# Run as background service (checks every 15 min; LIBROFM_POLL_MINUTES)
bun run service.ts
```

## Architecture

```
cli.ts              — CLI entry point (yargs commands: list, get, check, history)
service.ts          — Long-running service (checks for new books every LIBROFM_POLL_MINUTES, default 15)
src/
  LibroFmClient.ts  — Main client: login, getLibrary, downloadBook, getNewBooks, getHistory
  APIHandler.ts     — HTTP layer: login, library, download-manifest, packaged_m4b endpoints
  lib/
    Config.ts       — Credentials config (JSON file in data/config/, overridden by env vars)
    Directories.ts  — Path constants (data/, downloads/, logs/, cache/, config/). LIBROFM_DATA_DIR
                      overrides data/; a compiled binary whose build dir is gone uses
                      $XDG_DATA_HOME/libro. Creates only the app data dirs (0700 where
                      chmod is allowed); the download dir is created by the first download
    DownloadClient.ts — File download + zip extraction: parts are streamed to disk (never
                      whole in memory) in <download dir>/.libro-partial, unzipped there
                      with yauzl one entry at a time, and moved into place with renames.
                      downloadM4b() stages a packaged m4b the same way (inStaging())
    InputHandler.ts — Interactive prompts (@inquirer/* for credentials, selection)
    Logger.ts       — Winston logger + @LogMethod decorator (redacts credentials). Log files are
                      kept across runs and rotated (3 × 10 MB per level); exitAfterLogs().
                      Console colours only on a terminal (not in docker logs). useJsonConsole()
                      switches the service's console to JSON lines (LIBROFM_LOG_FORMAT=json)
    LogFormat.ts    — jsonLogLine(): one winston info as one redacted JSON line (side-effect free)
    Metrics.ts      — Prometheus counters/gauges (text format 0.0.4, no dependencies) and the
                      service's GET /metrics endpoint: off unless LIBROFM_METRICS_PORT is set,
                      bound to 127.0.0.1 unless LIBROFM_METRICS_HOST says otherwise
    Security.ts     — Secret redaction, libro.fm host check, path guards, atomic (temp + rename)
                      and 0600 file writes, readJsonObject(), chmodIfPermitted() (EPERM from
                      a mount the app doesn't own, or a ZFS ACL, leaves the mode to the ACL)
    History.ts      — Per-title listening history from library user_metadata (text/JSON/CSV)
    State.ts        — Local book state (data/config/state.json)
    Concurrency.ts  — mapWithLimit: Promise.all with a cap on calls running at once
  types.d.ts        — Global TypeScript types (Audiobook, AudiobookMap, etc.)
```

### Data Flow

1. `Config` loads credentials from env (`LIBROFM_USERNAME`, `LIBROFM_PASSWORD`) or `data/config/config.json`
2. `LibroFmClient.init()` logs in via `APIHandler` if no authToken, saves token to config.
   `getLibrary()` fetches every page or throws; it never returns a partial library. When the
   API answers 401/403 (`APIHandler.isAuthFailure`) the token is cleared, `ensureLoggedIn()`
   logs in again from the configured credentials (never prompts) and the fetch is retried
   once. Missing or rejected credentials throw `CredentialsError` (see
   `APIHandler.isRejectedLogin`): the service stops checking but keeps running (a container
   restart policy would restart an exited service and log in again every minute) and repeats
   the error hourly; the CLI prints the message. Network errors, 429/5xx and the ELB gate's
   empty 401 are thrown as is, the token is kept, and the service retries at the next check. Every API request times out after
   `APIHandler.requestTimeoutMs`; a download part is aborted after `DownloadClient.stallTimeoutMs`
   without data
3. CLI commands call `client.getLibrary()` -> `APIHandler.fetchLibrary()` -> paginated API
4. `client.downloadBook()` -> `APIHandler.fetchDownloadMetadata()` -> `DownloadClient.downloadFiles()`.
   With format `m4b` (`LIBROFM_M4B=true`, `get --m4b`), `APIHandler.fetchPackagedM4bUrl()` ->
   `DownloadClient.downloadM4b()` instead; a title without an m4b falls back to the MP3 tracks.
   The manifest is fetched either way: its track list is what the history measures against
5. `State` tracks downloaded books in `data/config/state.json` (mode `0600`) as a map of ISBN →
   `StateData`. Its `meta`, like the `metadata.json` saved next to each book, is a
   `StoredDownloadMetadata`: the manifest without its signed part URLs

### External Dependencies

- **Libro.fm API**: `https://libro.fm` — OAuth2 password grant, REST endpoints.
  Proprietary — see "Libro.fm API gotchas" below.
- **Bun**: Runtime and bundler (no Node.js required)
- **TypeScript**: Strict mode, `noEmit: true`, path alias `@/*` -> `src/*`

## Libro.fm API gotchas

Libro.fm publishes no API and ships no open-source client; endpoints, headers,
and versions are reverse-engineered from the Android app (`fm.libro.librofm`).
The most current reference is the weekly APK probe in
[Bookclerk/bookclerk](https://github.com/Bookclerk/bookclerk) (`scripts/librofm-apk-probe`):
it decompiles the latest Play Store build, and its "Libro.fm API drift" issues
list the app's `/api/vN/` prefix, `versionName`, OkHttp user-agent and every
request/response field. [burntcookie90/librofm-downloader](https://github.com/burntcookie90/librofm-downloader)
is a second, hand-maintained reference (`LIBRO_FM_HEADERS` in its Dockerfile).

- **Current target: API v12, app 7.39.1, `okhttp/4.12.0`** (Oct 2026). Values live in
  `src/APIHandler.ts` (`libraryEndpoint`, `downloadEndpoint`, `userAgent`, `appVer`).
  The server also answers on `v7`–`v13`; only follow the version the app actually calls.
- **`X-LibroFm-AppVer` is required.** Since late 2025, the ELB in front of `/oauth/token`
  (and other endpoints) returns blanket `HTTP 401, content-length: 0, server: awselb/2.0`
  for requests missing this header — **regardless of credential validity**. With the
  header, bad credentials get a JSON 401 from `nginx` instead. An empty `awselb` 401 is
  the signature of the gate; it is not a stale password.
- **`User-Agent` must match a real Android app version** (`okhttp/X.Y.Z`). The app also
  sends `X-LibroFm-Device` and `X-LibroFm-OsVer`; we mirror them.
- **`download-manifest`** takes `isbn` and `client_version` (= app version). The app also
  sends a `format` (value unverified); omitting it returns the multi-part ZIP manifest
  `DownloadClient` expects.
- **`GET audiobooks/{isbn}/packaged_m4b`** returns `{ m4b_url }`: a signed, expiring URL of
  one m4b file for the whole book (APK `fetchAudiobookRemoteSource`). Not every title has
  one; burntcookie90's downloader treats any non-2xx as "no m4b" and falls back to MP3. We
  do that only for 4xx other than 401/403/429 (`fetchPackagedM4bUrl` returns undefined), so
  an outage or a rejected token is retried rather than turning an m4b into MP3s for good.
- **v12 shape changes**: manifest tracks report `length_msec` (was `length_sec`);
  `audiobook_info.pdf_extras` is a list; `trackCount` and `audio_language_display`
  replace `track_count` and `audio_language`; `user_metadata` bookmarks and tags are
  objects; the library response adds `ebooks` and `pending_preorders`.
- **ISBNs are typed as `long` in the app** and the API has sent both strings and numbers.
  `APIHandler` normalizes them to strings so they stay valid map/state keys.
- **Listening history**: `library` returns per-title `user_metadata` (`added_at`,
  `last_touched_at`, `finished`, `track_index` (0-based) + `track_seconds`, bookmarks, tags).
  There is no read endpoint for listening sessions: the app only `POST`s them to `listen`.
  `GET users/metadata/by_isbn/{isbn}` exists in the app but its response shape is unverified.
- When auth breaks, first probe `/oauth/token` with `curl` and dummy credentials: an
  `awselb` empty 401 means the header gate (bump `appVer`/`userAgent`); a JSON 401
  means headers are fine.

## Environment Variables

| Variable | Required | Description |
|----------|----------|-------------|
| `LIBROFM_USERNAME` | No | Libro.fm account email (fallback to interactive prompt) |
| `LIBROFM_PASSWORD` | No | Libro.fm account password (fallback to interactive prompt) |
| `LIBROFM_POLL_MINUTES` | No | Minutes between the background service's library checks (default 15; fractions allowed) |
| `LIBROFM_PARALLEL_DOWNLOADS` | No | Books downloaded at the same time, by the service and by `get` with several ISBNs (default 4) |
| `LIBROFM_M4B` | No | `true`: Libro.fm's packaged m4b per book (MP3 where there is none); `false`: MP3 tracks. Default `false`, `true` in the Docker image; `get --m4b` / `--no-m4b` override it |
| `LIBROFM_DOWNLOAD_DIR` | No | Where books are saved (default `downloads/`, or the folder chosen at the first interactive run) |
| `LIBROFM_DATA_DIR` | No | Where config, state, logs and cache live (default `data/`) |
| `LIBROFM_LOG_FORMAT` | No | `json`: the service's console log as one JSON object per line. Default `text`. The CLI and the log files are not affected |
| `LIBROFM_METRICS_PORT` | No | Port of the service's Prometheus `GET /metrics` endpoint. Unset (default): no endpoint |
| `LIBROFM_METRICS_HOST` | No | Address the metrics endpoint listens on (default `127.0.0.1`; `0.0.0.0` in a container that is scraped from outside) |

Only the username, auth token and download directory are persisted to `data/config/config.json`
(mode `0600`; `data/` is `0700`). Environment variables override the saved values, and when
`LIBROFM_USERNAME` names a different account than the saved one, the saved token is discarded.
The password is never written to disk — a fresh login takes it from `LIBROFM_PASSWORD` or an
interactive prompt, and an old config that still holds one is rewritten without it on the next
start.

## Handling secrets

- `@LogMethod` logs every argument at `silly` level, and `silly.log` is always written. All log
  output goes through `redact()`/`scrubString()` in `src/lib/Security.ts`: sensitive keys
  (`password`, `*token*`, `Authorization`, `username`, …), bearer tokens, signed-URL query
  params, and any value passed to `registerSecret()` are replaced with `[REDACTED]`.
- A new method that takes a credential positionally must declare it:
  `@LogMethod({ scope, secretArgs: [0] })`. `Config` registers the values it holds.
- The bearer token is only sent to `https://libro.fm` and its subdomains (`isLibroFmUrl`);
  CDN part URLs are fetched without it.
- Folder and file names built from API metadata or zip entries go through `safePathSegment` (which also drops the
  characters Windows/SMB forbid, so a NAS share shows the real name), and writes are checked
  with `isWithin` (download dir, cache dir, zip entries).
- Nothing on disk outside `data/config` holds a download credential: `DownloadClient.storedMetadata`
  strips the signed part URLs from what `saveMetadata` and `State.addBook` keep.
- The service and the CLI log only through `logger` (never `console.*`), so every line is
  redacted. After a final log line, exit with `exitAfterLogs()` rather than `process.exit()`.
- The JSON console format (`jsonLogLine`) runs the same `redact()`/`scrubString()` as the text
  format. Never write a log line past the logger (no `process.stdout.write` of log text).
- The metrics endpoint has no authentication. It stays off by default and on 127.0.0.1 unless
  configured, serves only `GET /metrics`, and exposes counts and timestamps only: never add a
  metric or label whose value comes from the library, the config or the environment (titles,
  ISBNs, usernames, paths, versions).
- `.dockerignore` excludes `data/` — never bake `data/config` or `data/logs` into an image.
