# Capture mode (design, not implemented)

Status: **draft for review** — written 2026-12-10, nothing built yet.
First user: the Mangago plugin (`packages/sources/mangago`, 0.1.2).

## 1. The problem

Some sites put Cloudflare in front of their HTML and turn away every automated
client while letting people's browsers straight through. Mangago is the worked
example (verified 2026-12-10):

| Client                                 | `www.mangago.me` HTML |
| -------------------------------------- | --------------------- |
| Node `fetch` (the SDK's `ctx.http`)    | 403 challenge         |
| Plain headless Chromium (`ctx.browser`)| 403 challenge         |
| A person's desktop Chrome              | 200, no challenge     |

Because browsers are never challenged they never get a `cf_clearance` cookie,
so the Cookie Bridge has nothing useful to forward. Everything except the HTML
works from the server: Mangago's reader script and images live on
`*.mangapicgallery.com`, which is not challenged.

Getting the server past the challenge (stealth browsers, fingerprint spoofing,
challenge solvers, residential proxies, a script driving a real Chrome) is out:
it breaks PLUGINS.md §10 and is an arms race anyway.

## 2. The idea

Kiri never loads the protected pages. **The user browses the site normally in
their own browser, and the Kiri extension forwards a copy of the pages they
open.** The plugin parses those copies exactly as it would parse a page it had
fetched; everything that _can_ be fetched from the server (images, scripts on
unprotected hosts) still is.

```
Your Chrome ──normal visit──▶ www.mangago.me          ✓ a person, let through
     │
     └─ Kiri extension: page matches a capture pattern
            POST { url, html } ──▶ Kiri /api/plugins/captures
                                       │ stored, sync queued for that series
                                       ▼
                         plugin sync: ctx.http.fetchText(url)
                           → served from the capture store, no network
                         images / chapter.js → normal network fetch
```

Example, Mousetrap on Mangago:

1. Open the series page. Kiri gets the chapter list and shows which chapters it
   doesn't have.
2. Open a chapter. Kiri decrypts the page list, downloads the images from the
   image server and unscrambles them. A click-through is enough; you don't
   have to read it.

The cost: Kiri only learns what you have visited. No unattended "new chapter"
checks for these sites (see §9 for the partial answer).

## 3. Principles

- **The extension never browses on its own.** It does not open tabs, navigate,
  click, scroll or prefetch. It only copies pages the user loaded. A "sync the
  backlog" button that opens tabs automatically is a non-goal — that is the
  automation the site is refusing.
- **Plugins barely change.** Capture is an SDK/transport feature: a plugin
  declares which URLs come from captures, and `ctx.http.fetchText` serves them.
  Parsers stay the same.
- **Opt-in, narrow, visible.** Only hosts the user granted in the extension,
  only URL patterns the plugin declares, and the popup shows what was sent.
- **Captured HTML is untrusted input.** It is only ever parsed by the plugin in
  its sandbox; Kiri never renders it.

## 4. Plugin and SDK contract

### 4.1 Descriptor

New optional `capture` block in `kiri-plugin.json` (descriptor schema bump,
still manifest v2 for the on-disk series manifest):

```json
"capabilities": ["network", "cookie", "capture"],
"capture": {
  "hosts": ["www.mangago.me"],
  "pages": [
    { "kind": "series",  "pattern": "^/read-manga/[^/]+/$" },
    { "kind": "chapter", "pattern": "^/read-manga/[^/]+/.+/(pg-1/)?$" }
  ],
  "source": "dom"
}
```

- `hosts` — pages on these hosts are **only** read from captures; the SDK never
  sends a request to them. Other hosts (the image CDN) behave as today.
- `pages[].pattern` — regex on the URL path (+ query); the extension sends a
  page only if it matches. `kind` drives the UI (series page vs chapter).
- `source` — `"dom"` (serialized DOM after load, the default) or `"response"`
  (see §6.2). A plugin must say which form its parser expects.
- New capability value `capture`; shows a "needs your browser" badge in
  Admin → Plugins instead of a warning badge.

### 4.2 Runtime

- Kiri passes `KIRI_CAPTURE_DIR` to `sync`/`discover`/`resolve`. Layout:
  `index.json` (`[{ url, file, capturedAt, kind }]`) plus one `.html` per page.
  Kiri writes only the captures relevant to that run (the series page and
  chapters not yet completed).
- `HttpClient.fetchText(url)` on a capture host: look up the normalized URL in
  the capture index → return the HTML. Miss → throw the new
  **`NEEDS_CAPTURE`** error (`retryable: false`, `details: { url, kind }`),
  without touching the network. `fetchBuffer` on a capture host → `INTERNAL`
  (binary capture is phase 2, §8).
- URL normalization shared by extension, server and SDK: lowercase host, drop
  fragment, drop `pg-N`-style tails only if the plugin says so — simplest is to
  let the plugin export `normalizeCaptureUrl(url)` and have the extension
  match on patterns only, with the server normalizing via the plugin's
  `resolve`-side rules. **Open question 1.**
- SDK sync loop: a chapter whose `listPages` throws `NEEDS_CAPTURE` is left
  `pending` with `note: "awaiting-capture"`, not `failed`, and does not count
  towards `chaptersFailed`. The final `result` event gains
  `chaptersAwaitingCapture`. A missing **series** page fails the whole run
  with `NEEDS_CAPTURE` (nothing can be listed without it).
- `testing.ts` fixture helper: `withCaptures({ [url]: html })` so plugin tests
  run the capture path with no network.

### 4.3 Docs

PLUGINS.md: new section "Capture mode", the error code, the descriptor block,
and an explicit line in §10 that capture is the supported answer for
person-only sites.

## 5. Server

### 5.1 Storage

```prisma
model CapturedPage {
  id          String   @id @default(uuid())
  pluginId    String   @map("plugin_id")
  url         String                       // normalized
  kind        String                       // "series" | "chapter"
  htmlGz      Bytes    @map("html_gz")     // gzip
  sha256      String
  capturedAt  DateTime @map("captured_at")
  sourceId    String?  @map("source_id")   // matched series, if any
  chapterId   String?  @map("chapter_id")  // matched chapter, if any
  plugin Plugin @relation(fields: [pluginId], references: [id], onDelete: Cascade)
  @@unique([pluginId, url])
  @@map("captured_page")
}
```

Retention: a series page is replaced by each new capture. A chapter page is
deleted once its chapter is `COMPLETED` (or after 30 days unmatched). Size cap
per page (5 MB before gzip) and per plugin (e.g. 200 MB).

### 5.2 API

`POST /api/plugins/captures` — extension token auth, same shape as
`/api/plugins/credentials` (token first, then body).

```json
{ "url": "https://www.mangago.me/read-manga/mousetrap/", "html": "<!DOCTYPE…",
  "capturedAt": "2026-12-10T20:15:00Z", "userAgent": "Mozilla/5.0 …" }
```

1. Host → plugin with the `capture` capability; unknown → 404 (extension
   stops sending for that host).
2. Path must match one of the plugin's `pages` patterns → else 422.
3. Match to a series: `kind: series` → `Source.normalizedUrl`; `kind: chapter`
   → `Chapter.sourceUrl` (already stored) within sources of that plugin.
   Unmatched series pages are kept (the user may add the series next) and
   offered in the "Add series" flow.
4. Store (upsert on `pluginId + url`; skip if `sha256` unchanged).
5. If matched: queue a sync for that source via `enqueueAutoSync`, debounced
   ~30 s so clicking through ten chapters makes one sync, not ten.
6. Response `{ matched: "series" | "chapter" | null, seriesTitle?, queued }`
   for the popup.

`GET /api/plugins/hosts` gains, per host, `capture: { pages: [...] }` so the
extension knows what to send. Existing cookie-only entries are unchanged.

### 5.3 Sync wiring

`runSourceSync` (apps/web/src/lib/plugins/sync.ts): for a plugin with
`capture`, write the source's captures into a per-job temp dir, pass
`KIRI_CAPTURE_DIR`, delete the dir afterwards. Map the new result counts and
`NEEDS_CAPTURE` into `Source.status` / `lastErrorCode` (a series-page miss is
an actionable state, not an error).

Auto-sync sweep: skip capture-plugin sources unless there is a capture newer
than the last sync — a timed sync can't fetch anything new by itself.

## 6. Extension

### 6.1 Changes

- Permissions: add `scripting` and `webNavigation`. Host access is still per
  site through the existing **Grant** flow (one click per host).
- `webNavigation.onCompleted` (main frame) on a granted capture host whose
  path matches a pattern → `chrome.scripting.executeScript` reads the page →
  POST to `/api/plugins/captures`. Same debounce idea as cookies: skip if the
  same URL was sent in the last minute with the same hash.
- Popup: per site a "Send pages automatically" toggle (default on once
  granted), and a recent-captures list: "Mousetrap — series page ✓ queued",
  "Chapter 53 ✓". A manual **Send this page** button for when automatic is off.
- Badge on the toolbar icon when the current page was sent (✓) or didn't match
  any series (?).

### 6.2 DOM vs response HTML

A content script sees the **DOM after scripts ran**, not the bytes the server
sent. Options:

- `"dom"`: `document.documentElement.outerHTML` at `document_idle`. Inline
  `<script>` text is kept (Mangago's `var imgsrcs = '…'` survives), but scripts
  may have rewritten markup. Cheapest; no extra request.
- `"response"`: re-read the raw HTML. Would need either a second request from
  the page (`fetch(location.href)` — another hit on the site, possibly
  uncached) or `chrome.debugger` (scary permission). Avoid unless a parser
  really needs it.

Default `"dom"`. **Mangago must be checked against a DOM capture** (save a page
with DevTools → Copy outerHTML after load, run the parser on it): the chapter
table and `imgsrcs` are expected to survive, but the reader script may add
elements.

### 6.3 Privacy

- Only granted hosts, only declared patterns. Nothing else is read or sent.
- The HTML can contain the user's own account details if they're logged in to
  the site. It goes only to their own Kiri instance, is gzip-stored, deleted per
  §5.1 retention, and never rendered. Say this in the extension README and the
  grant dialog.

## 7. UI

- **Source section** (series page) for a capture plugin:
  - "Last captured: series page 2 h ago". Nothing captured yet → a short
    explainer + "Open on Mangago" link (opens in the user's browser).
  - "5 chapters waiting for capture" with each chapter as a link to the site.
    The user clicks through them; the extension does the rest. This is a list
    of links, not an automated opener (§3).
  - `NEEDS_CAPTURE` is shown as a call to action, not a red error.
- **Add series**: pasting a capture-plugin URL with no capture yet → explain
  "open this page in your browser with the Kiri extension"; or pick from
  unmatched series captures ("You recently opened: Mousetrap — add it?").
- **Admin → Plugins**: "needs your browser" badge, link to extension setup.

## 8. Phase 2: images (only if needed)

Mangago doesn't need this. For a site whose images are also person-only, the
extension could send the images the page already loaded. In MV3 that means
re-reading them (`fetch` from the content script, usually served from the HTTP
cache) — more data, more permission surface, and capture-on-load must wait for
lazy images the user scrolled to. Design separately when a real site needs it;
the `fetchBuffer` → `INTERNAL` rule in §4.2 is the placeholder.

## 9. Finding new chapters

No unattended checks are possible. Mitigations:

- Visiting the series page (bookmark it) is the "check now".
- If a site publishes an RSS/Atom feed meant for feed readers and it isn't
  challenged, a plugin may poll it for "new chapter" notifications only, with
  the actual pages still coming from captures.
- Optional reminder: "Mousetrap's series page hasn't been captured for 14
  days."

## 10. Build order

1. **SDK**: descriptor `capture` block + validation, `NEEDS_CAPTURE`, capture
   store in `HttpClient`, sync-loop "awaiting capture", `withCaptures` test
   helper, PLUGINS.md. Unit tests.
2. **Mangago plugin**: declare `capture`, check the parser on DOM captures,
   fixture tests through `withCaptures`. (Can be done straight after 1, before
   any server work, to prove the contract.)
3. **Server**: `CapturedPage` migration, `POST /api/plugins/captures`, hosts
   endpoint extension, sync wiring, debounced enqueue, auto-sync skip,
   retention job. Integration tests (`*.int.test.ts`).
4. **Extension**: scripting + webNavigation, capture-on-load, popup toggle and
   recent list, README.
5. **UI**: source section states, add-series flow, admin badge.
6. End-to-end on the server (10.10.10.40): grant, open Mousetrap, open two
   chapters, confirm the sync lands pages.

Release: core + SDK + extension go in one alpha. Plugins stay uncommitted as
usual.

## 11. Open questions

1. **URL normalization** — one shared rule (SDK helper the server also
   imports) vs. a plugin-exported `normalizeCaptureUrl`. Leaning: SDK helper
   with per-plugin options (strip `pg-N`, force `www`), since the extension
   can't run plugin code.
2. **Shared library, multiple users** — captures are per plugin, not per user.
   Fine for a single-household Kiri; revisit if Kiri gains multi-tenant use.
3. **Extension token scope** — the same token now also accepts page uploads.
   Keep one token, or add a scope flag so a leaked cookie-only token can't
   push HTML?
4. **Firefox** — MV3 `scripting` works there too, but the extension is
   Chrome-only today; out of scope unless asked.
5. **Mobile** — reading on a phone browser won't capture anything. Acceptable
   for v1; note it in the UI.

## 12. Revisions after review (2026-12-11) — these override §4–§10

Reviewed by Gemini 4 Neon (high) against the code; claims spot-checked. Where
this section and the text above disagree, **this section wins**.

### Decisions

- **Q1 → declarative normalization, mirrored.** The descriptor gets
  `capture.normalize: { canonicalHost?, stripTrailingSegment? (regex, e.g. "pg-\\d+/?$"), trailingSlash?: "add"|"strip"|"keep", stripQuery?: boolean }`.
  A pure `normalizeCaptureUrl(url, opts)` lives in `packages/source-sdk` **and**
  is mirrored in `apps/web` (the web app deliberately never imports the SDK —
  see `sdk-link.ts`), with one shared conformance fixture both test suites run
  (same pattern as `protocol.ts` / `semver.ts`). The extension sends raw
  `location.href`; the server normalizes on ingest; `HttpClient` normalizes on
  lookup. Lowercase host, drop fragment, always.
- **Q3 → one extension token for v1**, compensated by: token checked before
  the body is read, a streaming body cap, rate limit, per-plugin storage cap,
  encryption at rest, and the network allow-list below.
- **Cut for v1:** `capture.source` (DOM only), `note: "awaiting-capture"` on
  manifest/DB chapters (a `PENDING` chapter on a capture source already means
  that; the `result` event carries `chaptersAwaitingCapture`),
  `CapturedPage.sourceId/chapterId` (look up by `(pluginId, url)`), the
  "You recently opened…" picker, the toolbar badge and the recent-captures
  history list in the popup.

### Step 1 — SDK (changes to §4)

- Descriptor `capture` block: `hosts` (exact hostnames, must be a subset of the
  descriptor's `hosts`; Mangago lists both `www.mangago.me` and `mangago.me`),
  `pages: [{ kind: "series"|"chapter", pattern }]` (regex on path+query;
  validated: ≤ 10 rules, ≤ 200 chars each, compiles, no backreferences),
  `normalize` (above), and **`fetchHosts`**: the only hosts a capture plugin's
  `ctx.http` may reach over the network (e.g. `["*.mangapicgallery.com"]`).
  Captured HTML is attacker-influenced, so URLs pulled out of it must not
  reach arbitrary hosts (the Node sandbox can't restrict network). Requests to
  other hosts throw `INTERNAL` without touching the network. Fixture/test mode
  (`startFixtureServer`) is exempt the same way existing test overrides are.
- `NEEDS_CAPTURE` error code with its own exit code, plus optional `details`
  on the `error` event — in SDK `protocol.ts`/`errors.ts` (the host mirror in
  `apps/web/.../process.ts` is step 3, but keep the wire format identical).
- `HttpClient`: capture hosts are served only from `KIRI_CAPTURE_DIR`
  (`index.json` + `.html` files), miss → `NEEDS_CAPTURE` with
  `details: { url, kind }`; `fetchBuffer` on a capture host → `INTERNAL`.
- Sync loop (`define.ts` `runSync`): a chapter whose `listPages` throws
  `NEEDS_CAPTURE` stays `pending`, emits **no** `downloading` event, does not
  rewrite `manifest.json` per miss (checkpoint only on real state changes and
  at the end), doesn't count as failed, and doesn't count against `--limit`.
  `result` gains `chaptersAwaitingCapture`. A series-page miss (in
  `listChapters`/`resolve`) fails the run with `NEEDS_CAPTURE`.
- `testing.ts`: `withCaptures(map)` → `{ dir, env: { KIRI_CAPTURE_DIR }, close() }`,
  composing with `startFixtureServer` and `runPlugin`.
- PLUGINS.md: a "Capture mode" section, the error/exit code, the descriptor
  block, and a §10 line that capture is the supported answer for
  person-only sites.

### Step 2 — Mangago

Declare `capture` (both hosts, `canonicalHost: "www.mangago.me"`, chapter
pattern allowing any `pg-\d+/?`, strip `pg-N` in normalization,
`fetchHosts: ["*.mangapicgallery.com"]`). Require `https:` for reader script
and image URLs outside test mode. Fixture tests through `withCaptures` with
**real DOM captures** (outerHTML after load, series + chapter) supplied by the
user, in both reader modes if Mangago has more than one.

### Step 3 — Server (changes to §5)

- `CapturedPage { id, pluginId, url (normalized), kind, htmlEnc (gzip then
  encryptSecret, as cookieEnc), sha256, bytes, capturedAt }`, unique
  `(pluginId, url)`. `Plugin.captureConfig Json?` filled by `descriptorFields`
  in `registry.ts`; descriptor schema in `contracts/plugins.ts` validates it.
- `POST /api/plugins/captures`: `withPublic({})`, check
  `hasValidExtensionToken` **first**, then `readTextWithin(req, ~6 MB)`, Zod
  (html ≤ 5 MB, url ≤ 2048 chars), `checkRateLimit`. Reject Cloudflare
  challenge pages (reuse the `looksLikeChallenge` heuristics) so one never
  overwrites a good capture. Per-plugin cap on stored bytes → 507. Upsert,
  skip if sha256 unchanged.
- Matching: series by `Source.normalizedUrl`; chapter by normalized
  `Chapter.sourceUrl` within that plugin's sources (normalize both sides —
  Mangago stores raw `/pg-1/` URLs). Sync picks captures by
  `(pluginId, url IN [series url, …pending chapter urls])`.
- Debounce map on `globalThis` (route bundles get separate module instances);
  after enqueue always `triggerJobProcessing()`; a 409 (sync already queued or
  running) is fine because `runSourceSync`, when it ends, re-checks for
  captures newer than its snapshot and enqueues one follow-up sync.
- Sandbox: `SandboxPaths.captureDir` → `--allow-fs-read` only. Pass
  `KIRI_CAPTURE_DIR` to sync **and resolve** runs.
- `resolve`: pass the series capture, keep `NEEDS_CAPTURE` as
  `needsCapture: true` (+ plugin id/name) in `ResolveUrlResponse`, never cache
  it, and evict the URL from the resolve cache on capture ingest.
- `process.ts`: mirror `NEEDS_CAPTURE`, its exit code and `details`.
  `handleFailure`: `NEEDS_CAPTURE` → source `PENDING`,
  `lastErrorCode: "NEEDS_CAPTURE"`, no `SYNC_FAILED` notification.
- `hosts` endpoint: plugins with `cookie` or `capture`; each entry
  `{ host, pluginId, pluginName, cookie: boolean, capture: { pages, normalize } | null }`.
- Auto-sync sweep skips capture plugins. Retention in `runRetention()`: delete
  a chapter capture once its chapter completes, every chapter capture after
  30 days, series captures after 90 days or when no source uses them.

### Step 4 — Extension (changes to §6)

Main frame only (`frameId === 0`); the injected function returns
`{ url: location.href, html: outerHTML }` together and the URL is re-checked
against host + pattern; dedupe state in `chrome.storage.session` with a
per-URL cooldown (~60 s) as well as the hash; skip challenge pages; capture
origins are `https://<host>/*` only (no wildcard subdomain, no http);
cookie-forwarding only for entries with `cookie: true`. Popup: per-site
auto-send toggle, **Send this page** button, last capture time/result.

### Step 5 — UI

Source states, "N chapters waiting for capture" as plain links, `NEEDS_CAPTURE`
as a call to action, add-series explanation when `needsCapture`, and an Admin
→ Plugins "needs your browser" badge.
