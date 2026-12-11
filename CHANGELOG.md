# Changelog

All notable changes to Kiri are documented here. Kiri 2.0 is a ground-up
rewrite of Kiri 1.x (`readingtracker`) in a new repository — see "Breaking vs
1.x" below before treating this as an upgrade.

## 2.0.0-alpha.10 (2026-12-11)

### Sync Progress & Notifications

- **Sync progress shows counts**: the job strip now reads
  "Chapter 3 of 66 · page 12/30" with a percentage, and the bar fills across
  the whole sync instead of restarting each chapter. Early phases ("Looking up
  the series…", "Finding chapters…", "Waiting to start…") show an
  indeterminate bar. The admin jobs list uses the same display and names the
  series.
- **One notification per sync**: followers get a single
  "Series: N new chapters" notification linking to the series, instead of one
  per chapter; the person who started the sync gets only that summary.
- **Notifications stacked by series**, newest on top, with an
  "N more from this series" toggle; opening a stack marks it all read.
- **In-progress syncs in the notification panel**, with a pulsing dot on the
  bell while a job is running.
- Moved the Members card under the progress card on the series page.

### Capture Mode & Plugins

- The Browser Bridge extension token no longer reveals `PRIVATE` series titles
  through the captures endpoint or `/pending`.
- Adult plugins are skipped by URL resolve and configure for users without
  **Show adult content**; the resolve cache is partitioned by that setting.
- Fixed a follow-up sync race and capture directory permissions; debounced
  capture syncs are flushed on shutdown.

## 2.0.0-alpha.9 (2026-12-11)

### Capture Mode

- Fixed `sourceCaptureView` and `GET /api/plugins/captures/pending` to include
  `FAILED` chapters (not only `PENDING`) when their capture HTML is missing, so
  chapters that failed from a transient CDN error or plugin reinstall are
  offered again in both the Source card and the Browser Bridge's **Auto-capture**
  queue.

## 2.0.0-alpha.8 (2026-12-11)

### Capture Mode & UI

- **Assisted chapter capture (Extension v2.2.0 + Server)**: added
  `GET /api/plugins/captures/pending?url=…` so the Kiri Browser Bridge popup
  shows how many chapters of the current series are waiting to be captured, with
  both a single-step **Open next** button and a user-started **Auto-capture**
  batch runner (5 / 10 / 25 / 50 / up to 100 chapters) that steps through the
  current tab with a 3.5–6.5 s randomized pause, toolbar badge progress, and
  immediate stop on Cloudflare challenges, errors, tab close, or navigating
  away.
- **Snappier capture syncs**: reduced the capture-sync batching debounce from
  30 s to 10 s.
- **Cleaner job status banners**: updated `JobStatusStrip` to hide
  `NEEDS_CAPTURE` failures (already shown as a call to action in the Source
  card) and hide superseded older failed jobs once a newer job of the same kind
  queues, runs, or succeeds.

## 2.0.0-alpha.7 (2026-12-11)

### Capture Mode (SDK, Server, Browser Bridge Extension & UI)

- **Browser capture mode**: added end-to-end support for plugins whose sites
  block automated clients while allowing desktop browsers through. Users browse
  normally in desktop Chrome with the Kiri Browser Bridge extension, which
  forwards matching series/chapter HTML to Kiri while the server continues to
  fetch images normally.
- **SDK (`@kiri/source-sdk`)**: added the descriptor `capture` block (`hosts`,
  `pages`, `normalize`, and network `fetchHosts` allow-list), `NEEDS_CAPTURE`
  error code (exit 8) with `{ url, kind }` details, read-only
  `KIRI_CAPTURE_DIR` backing for `ctx.http.fetchText`, `chaptersAwaitingCapture`
  sync reporting, `withCaptures` test helper, and `docs/PLUGINS.md`
  documentation.
- **Server & database**: added `CapturedPage` migration (`0003_captured_pages`)
  with gzip + AES-256-GCM encryption at rest, `POST /api/plugins/captures`
  (token-first auth, streaming size cap, rate limit, Cloudflare challenge
  rejection, per-plugin storage cap), extended `GET /api/plugins/hosts`,
  debounced & follow-up sync wiring, read-only sandbox `captureDir`, `resolve`
  capture handling + cache eviction, auto-sync skip for capture plugins, and
  capture retention pruning.
- **Extension 2.1.0 ("Kiri Browser Bridge")**: added `scripting` and
  `webNavigation` capture-on-load for granted capture origins (`https://<host>/*`),
  challenge-page filtering, session dedupe/cooldown, per-site auto-send toggle,
  and a manual **Send this page** button.
- **UI**: added capture states in the series Source section (call-to-action for
  `NEEDS_CAPTURE`, last-captured timestamp, plain links for chapters waiting for
  capture, live debounce polling), browser-capture guidance with **Check again**
  in Add Series and Connect Source, and the `"Needs your browser"` badge +
  Browser Bridge setup card in Admin → Plugins.

## 2.0.0-alpha.6 (2026-12-10)

### Plugins

- Fixed series re-attached by a plugin install (Kiri 1.x imports waiting for
  that site, or series whose plugin was broken) getting stuck on "Sync
  queued…": the install now queues a real sync for each one that has a URL,
  instead of leaving them for the auto-sync sweep, which never reached them
  with auto-sync off. These run as auto-syncs, so no per-series "Sync
  finished" notification.

## 2.0.0-alpha.5 (2026-12-10)

### Browser Plugins & SDK

- Fixed `@kiri/source-sdk` `loadPlaywright()` to load CJS `playwright` via
  `createRequire` (unwrapping `mod.chromium ?? mod.default?.chromium`) and
  surface non-`MODULE_NOT_FOUND` errors (such as `ERR_ACCESS_DENIED`) verbatim
  instead of swallowing them as `"playwright is not installed"`.
- Added Node `--permission` sandbox read allowances for Playwright's load-time
  Linux probes (`/proc/sys/fs/binfmt_misc/WSLInterop`, `/run/WSL`,
  `/proc/version`, `/etc/os-release`) for browser-capable plugins.
- Pointed `/app/.playwright-chromium-path` (`PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH`)
  in the `-browser` container image at Playwright's `chrome-headless-shell`
  binary instead of full `chrome`, avoiding `chrome_crashpad_handler` SIGTRAPs.
- Added `"select"` setting type (with required `options`) to the plugin
  descriptor schema and `filterPluginSettings()`.

## 2.0.0-alpha.4 (2026-12-10)

### Kiri 1.x Importer

- Prevented re-imports from overwriting newer Kiri 2 changes (reading
  positions, library entries, sources, settings, credentials, and profiles):
  mapped rows now update only when Kiri 1.x is strictly newer, while newer Kiri
  2 values are preserved and listed under `KEPT_NEWER_V2_VALUE` in both dry-run
  and real reports.
- Fixed inflated dry-run and re-run `updated` counts across chapters, pages,
  library entries, sources, reading positions, settings, and credentials, and
  reported actual delta bytes to transfer plus `skipped` rip folder counts.
- Upgraded file copy skip checks to compare `manifest.json` by content and page
  files by size + `mtime` (preserving source `mtime` on copy) so same-size
  re-ripped pages are refreshed.
- Fixed stale finished-job progress (`report — 0/4`), added automatic detection
  when the 1.x URL accidentally points at Kiri 2's own database
  (`V1_IS_V2_DATABASE`), and added a separate Host/User/Password mode in the
  admin import form that automatically percent-encodes passwords.

## 2.0.0-alpha.3 (2026-12-10)

### UI & Reader

- Refreshed the header frog mascot with a crisp 16×16 retro pixel-art inline
  SVG frog (with a flaming red pixel frog variant when long-pressing into Spicy
  mode).
- Tapping a pinned note marker in the reader now opens a compact floating
  speech bubble anchored to the pin (with inline spoiler reveal and one-tap
  escalation to the full Notes panel for replying or editing) instead of
  immediately covering the page with the full Notes dialog.

## 2.0.0-alpha.2 (2026-12-10)

### Security & Auth

- Hardened authentication, authorization, and session handling: fresh DB
  re-verification on admin routes, advisory-locked first-admin creation and
  last-admin protection, atomic invite redemption and expiry checks,
  Cloudflare Access provisioning fixes, replay protection on CLI password
  reset, SSR redirect on expired sessions, and strict `AUTH_TRUST_PROXY`
  rate-limit IP handling.
- Hardened SSRF and network boundaries (`safe-fetch` IPv6 private/translation
  ranges, cross-origin redirect header stripping, oversized body cancellation),
  restricted `PRIVATE` series visibility changes to the creator, masked private
  series in bulk endpoints, and restricted `V1_IMPORT` jobs to admins.
- Upgraded `next` (16.5.1), `better-auth` (1.7.30), `sharp` (0.35.6), and `zod`
  (4.6.7) to resolve dependency advisories.

### Plugins, Jobs & Content

- Defaulted `KIRI_PLUGIN_SANDBOX` to `on` (removing child-stderr-triggered
  unsandboxed retries), hardened plugin zip extraction and symlink/path checks,
  and enforced per-series `CUSTOM` auto-sync and `jobLogRetentionDays`.
- Fixed PDF import standalone bundling (`pdf.worker.mjs`), duplicate handling,
  failure cleanup, and upload session completion concurrency.
- Preserved manual and PDF chapters across plugin syncs in `@kiri/source-sdk`,
  skipped re-downloading cached pages, fixed MangaDex, MangaFire, and
  WeebCentral scrapers, and hardened the Kiri 1.x importer against crash-resume
  and per-series failures.
- Added missing foreign-key indexes (`0002_fk_indexes`).

### Frontend, Offline & Extension

- Fixed offline download delete-vs-active-run race, suppressed the false
  service-worker update toast on first install, and bypassed sync-queue backoff
  on manual "Sync now" and `online` events.
- Fixed reader zoom reset across chapters and pointer cancellations, bounded
  image preloading, routed chapter-read toggles through the offline transport,
  fixed notes reply counts and spoiler retries, and improved auth form error
  handling and browser-extension capture serialization.

## 2.0.0-alpha.1 (2026-09-30)

### Auth

- Password reset links: Admin → Users → **Reset password** issues a
  one-time link (72 h, single use, stored hashed) for any other user, to hand
  over like an invite — Kiri still sends no email. Redeeming it at
  `/reset-password` signs that account out everywhere.
- Break-glass reset for any account, admins included:
  `node /app/reset-password.mjs <email>` inside the container (see
  docs/DEPLOY.md → Password resets).
- Profile changes to `showAdult` / display name take effect on the next
  request instead of after the 60 s session cookie cache expires.

### Library

- Library cards are all the same height; 18+, Book club and Private moved onto
  the cover.
- Long-press the header mascot to toggle adult content ("spicy mode", back from
  Kiri 1.x). It flips the profile's **Show adult content** setting; with it
  off, the library and continue-reading hide every adult series, including
  ones you added.
- The series page has a full-width Continue / Start reading button under the
  title.

## 2.0.0-alpha.0 (unreleased)

Initial alpha of the Kiri 2.0 rewrite: real accounts, a plugin system for
content sources, a reliable offline reader, first-class chapters/pages,
frame-anchored notes, and a one-shot Kiri 1.x importer.

### Auth

- Real accounts via better-auth: email + password, DB-backed sessions, admin
  roles — replaces Kiri 1.x's proxy-trusted-header identity with no sessions
  and no ownership checks.
- Invite-only registration by default (`AppSetting.registrationMode`: `INVITE`
  / `OPEN` / `CLOSED`); single-use, hashed, optionally email-pinned invite
  tokens managed from Admin → Invites.
- `/setup` wizard creates the first account and makes it admin while the user
  table is empty.
- Optional Cloudflare Access mode (`AUTH_CF_ACCESS`): verifies the
  `Cf-Access-Jwt-Assertion` header and links or creates a Kiri user by email.
- `src/proxy.ts` (Next 16's `proxy` convention) gates every non-public route
  on session-cookie presence; every route re-resolves identity and every
  byte-serving route re-checks series visibility on each request.

### Library

- Series `visibility` (`SHARED`/`PRIVATE`) as the tenancy boundary within one
  shared library per instance, plus per-viewer adult-content gating
  (`showAdult`) — enforced server-side (`src/lib/authz.ts`), not just in the
  browser.
- Series CRUD with real ownership checks (creator-or-admin) — Kiri 1.x let
  any signed-in user edit, reassign or delete any series.
- Book-club enrollment fixed to actually enroll members when a series is
  created with `isBookClub` set.
- Server-side filter/sort/search (Postgres `tsvector`) and cursor pagination
  for the library list.

### Content & reader

- Chapters and pages are first-class Postgres rows (`Chapter`, `Page`) —
  ingested from a plugin/import manifest once, then served from the database,
  not re-parsed from `manifest.json` on every dashboard render.
- Real image dimensions stored per page, so the reader never reflows.
- One reader route (`/read?series=&chapter=&page=`), replacing Kiri 1.x's
  separate online/offline reader implementations.
- Manual chapter upload (zip/images) and PDF import via a resumable, chunked
  upload session (8 MiB chunks).
- Image optimization (WebP) updates existing `Page` rows in place, so notes
  anchored to a page never move.

### Jobs & uploads

- Postgres-backed job runner (`src/lib/jobs/`) replacing Kiri 1.x's
  `rip-queue.ts`: conditional-update claiming, configurable concurrency
  (`JOB_CONCURRENCY`), a heartbeat column so a crashed worker's job is
  reclaimed automatically instead of only at boot, and two-sided cancellation
  (DB flag + in-process abort, with `SIGTERM`→`SIGKILL` to a plugin
  subprocess's whole process group so an abandoned Chromium doesn't outlive
  its job).
- Chunked, resumable uploads (`src/lib/uploads/`) for manual/PDF chapter
  import.

### Plugins

- Content sources are no longer baked into the app. Kiri ships with **zero**
  installed plugins; every site is a small Node program, installed from a
  git URL, an HTTPS zip, an uploaded zip, or a drop-in folder.
- `@kiri/source-sdk` (`packages/source-sdk`) absorbs the ~800 lines of
  boilerplate every Kiri 1.x ripper reimplemented (HTTP retry, manifest I/O,
  concurrency, path sanitization) behind `definePlugin`.
- Subprocess protocol v1 over stdio: JSON-Lines events, a closed error-code
  set, and nothing secret on `argv` (Kiri 1.x passed cookies on `argv`,
  visible via `ps`) — credentials arrive through an allowlisted environment
  instead.
- Node `--permission` sandboxing for plugin subprocesses
  (`KIRI_PLUGIN_SANDBOX=on|warn|off`, default `warn`).
- Plugin credentials (cookies) encrypted at rest with AES-256-GCM, keyed from
  `APP_SECRET` via HKDF, with key-rotation support (`APP_SECRET_PREVIOUS`) —
  Kiri 1.x stored them in plaintext.
- The Kiri Cookie Bridge browser extension (`extension/`) now asks the server
  which hosts matter (`GET /api/plugins/hosts`) instead of shipping a
  hardcoded site list.
- `packages/source-template`: a working example plugin against a local
  fixture site, doubling as the plugin end-to-end test fixture.

### Offline

- Rebuilt service worker (Serwist configurator mode) fixing the structural
  causes of Kiri 1.x's offline failures: the reader shell is precached and
  reachable without a session, navigations fall back to a precached
  `/offline` page, and the worker registers immediately in production instead
  of waiting for a full online page load.
- `/offline` hub: downloaded series, cached covers, continue reading, storage
  usage, and per-series removal.
- Sync queue for reading position, chapter-read state, and notes authored
  offline, flushed on reconnect and on `pagehide`.
- Offline behavior is covered by Playwright e2e tests that install the
  service worker, download a chapter, and verify reading, notes, and progress
  work with the network off.

### Notes

- New feature: threaded notes anchored to `(series, chapter, page)`, with an
  optional normalized pin point on the page image.
- Spoiler-safe by default: a note is hidden unless the viewer wrote it, has
  `showSpoilers` on, or has read at least as far as the note's anchor; authors
  can also flag a note `isSpoiler` explicitly.
- Notes authored while offline queue through the same sync queue as reading
  progress.

### Importer

- One-shot, read-only, idempotent importer (`src/lib/import-v1/`) for a
  running Kiri 1.x database and its `rips`/`covers` data directory — admin UI
  and CLI (`import:v1`), dry-run first, safe to re-run to top up.
- Sites with no matching installed plugin import as `NEEDS_PLUGIN`: existing
  chapters stay fully readable, and syncing resumes automatically once a
  matching plugin is installed.
- See [`docs/MIGRATING_FROM_V1.md`](docs/MIGRATING_FROM_V1.md) for the full
  guide.

### Ops / Docker / CI

- New npm workspaces monorepo layout (`apps/web`, `packages/source-sdk`,
  `packages/source-template`, `extension/`, `docker/`, `docs/`).
- Multi-stage, workspace-aware `docker/Dockerfile`: no per-plugin `COPY`s, an
  SDK tarball packed into the image for plugin installs, and a separate
  `browser` variant (`kiri:*-browser`) carrying Playwright's own Chromium for
  browser-capability plugins, instead of the Debian `chromium` package that
  crashed in headless containers.
- `docker compose` quick start needing only two required values
  (`POSTGRES_PASSWORD`, `APP_SECRET`).
- CI (`.github/workflows/ci.yml`): lint, typecheck (including the service
  worker's separate `tsconfig.sw.json`), unit + integration tests against an
  embedded Postgres, Playwright e2e against a production build, and a Docker
  build validation of the `runner` target. `publish-ghcr.yml` publishes both
  image variants on version tags.

## Breaking vs 1.x

Kiri 2.0 is **not** an in-place upgrade — it lives in a new repository
(`Kiri2`, package `kiri`, formerly `readingtracker`) with a new database
schema, and requires a deliberate one-shot migration:

- **New repository and package name.** There is no `git pull` path from Kiri
  1.x; deploy Kiri 2.0 as a fresh instance.
- **Plugins are not bundled.** The ~30 site rippers built into Kiri 1.x do
  not ship here. A freshly deployed Kiri 2.0 instance can track series and
  read already-downloaded content, but syncing new chapters for any given
  site needs that site's plugin installed first (a separate repository,
  `kiri-sources`, converts them over time).
- **New data layout and database schema.** Chapters/pages move from a
  manifest file re-read per request into first-class database rows; the
  Prisma schema, table names and most IDs are new. The importer
  (`docs/MIGRATING_FROM_V1.md`) reads a 1.x install directly and reproduces
  it here — it does not modify the 1.x install, and can be re-run safely.
- **New auth model.** Kiri 1.x's trusted-header identity (no passwords, no
  sessions) is replaced by real accounts. Imported 1.x users get
  `mustSetPassword` and a one-time invite link rather than instant access,
  unless the instance runs in Cloudflare Access mode, in which case a
  verified identity links automatically by email.
