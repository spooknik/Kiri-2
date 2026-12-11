// Service worker. Owns:
//   - fetching the host list this Kiri instance's installed plugins care
//     about (GET /api/plugins/hosts, bearer token from options)
//   - capturing + POSTing cookies for granted hosts whose entry says
//     `cookie: true` (chrome.permissions — always requested from a direct
//     user gesture in the popup or options page; this file only ever
//     *checks* grants, never requests them, since request() requires that
//     gesture)
//   - capture mode: copying series/chapter pages the user opened on a granted
//     capture host and POSTing them to /api/plugins/captures (see
//     docs/CAPTURE-MODE.md). It never opens, navigates, clicks or prefetches
//     anything — it only reads a page after the user loaded it.
//   - reacting to cookie changes, navigation, a daily alarm, and manual
//     "send cookies" / "send this page" messages from the popup
//
// MV3: the worker is suspended between events, so nothing here relies on
// in-memory state surviving from one event to the next — dedupe state lives
// in chrome.storage.session, settings and last results in chrome.storage.local.
import {
  MAX_CAPTURE_HTML_BYTES,
  MAX_CAPTURE_URL_LENGTH,
  captureDedupeKey,
  captureEntryForUrl,
  captureOrigins,
  cookieOrigins,
  filterBatchChapters,
  looksLikeChallengePage,
  matchCapturePage,
  nextBatchDelayMs,
  normalizeHostList,
  originsForEntry,
  pruneSentLog,
  sameCapturePage,
} from "./capture.js";
import { buildCookieHeader, cfClearanceValue, matchKnownHost } from "./cookies.js";

const ALARM_NAME = "kiri-refresh-hosts";
const ALARM_PERIOD_MINUTES = 24 * 60;
const BATCH_WATCHDOG_ALARM = "kiri-batch-watchdog";
const BATCH_LOAD_TIMEOUT_MS = 45 * 1000;
// Debounce: a granted host's cookies can change many times in a short
// window (page loads, redirects); don't re-POST more than once per host in
// this window unless cf_clearance itself changed (the value that actually
// matters to a plugin sync) or the caller forces it (popup "Send cookies").
const CAPTURE_THROTTLE_MS = 10 * 60 * 1000;
// Page capture dedupe: never re-send the same URL within the cooldown (a
// reload, or two tabs on one page), and don't re-send an unchanged page
// (same SHA-256) Kiri already accepted within the hash window. The popup's
// "Send this page" bypasses both.
const PAGE_COOLDOWN_MS = 60 * 1000;
const PAGE_HASH_WINDOW_MS = 30 * 60 * 1000;
const PAGE_SENT_LOG_MAX = 200;
// Prerendered documents whose activation we're waiting for (see
// onNavigationCommitted). Bounded; entries expire.
const PRERENDER_MAX = 20;
const PRERENDER_TTL_MS = 10 * 60 * 1000;
// Request timeouts: the host list is small; a page upload can be ~5 MB.
const HOSTS_TIMEOUT_MS = 15 * 1000;
const POST_TIMEOUT_MS = 30 * 1000;

async function getSettings() {
  const { instanceUrl, token } = await chrome.storage.local.get(["instanceUrl", "token"]);
  return { instanceUrl: instanceUrl || "", token: token || "" };
}

function authHeaders(token) {
  const headers = { "Content-Type": "application/json" };
  if (token) {
    headers["Authorization"] = `Bearer ${token}`;
  }
  return headers;
}

function apiUrl(instanceUrl, path) {
  return `${instanceUrl.replace(/\/+$/, "")}${path}`;
}

// Serializes read-modify-write cycles on storage within one worker lifetime,
// so two events finishing together don't drop each other's update. (Across a
// suspension there is nothing in flight to race with.)
let storageQueue = Promise.resolve();
function withStorageLock(fn) {
  const run = storageQueue.then(fn, fn);
  storageQueue = run.catch(() => {});
  return run;
}

/** The cached host list, normalized (older cached copies lack `cookie`/`capture`). */
async function loadHosts() {
  const { hosts = [] } = await chrome.storage.local.get(["hosts"]);
  return normalizeHostList(hosts);
}

async function isEntryGranted(entry) {
  return chrome.permissions.contains({ origins: originsForEntry(entry) });
}

/** Every host from the server's list the user currently has permission for. */
async function grantedHostsOf(hosts) {
  const granted = [];
  for (const entry of hosts) {
    if (await isEntryGranted(entry)) {
      granted.push(entry.host);
    }
  }
  return granted;
}

/** GET /api/plugins/hosts — refreshes the cached host list. */
async function fetchHosts() {
  const { instanceUrl, token } = await getSettings();
  if (!instanceUrl) {
    return { ok: false, reason: "no-instance-url" };
  }
  try {
    const response = await fetch(apiUrl(instanceUrl, "/api/plugins/hosts"), {
      headers: authHeaders(token),
      signal: AbortSignal.timeout(HOSTS_TIMEOUT_MS),
    });
    if (!response.ok) {
      return { ok: false, reason: `http-${response.status}` };
    }
    const data = await response.json().catch(() => null);
    // Keep the cached list rather than wiping it on a garbled answer.
    if (!data || !Array.isArray(data.hosts)) {
      return { ok: false, reason: "invalid-response" };
    }
    const hosts = normalizeHostList(data.hosts);
    // A fresh list also lifts any "Kiri said 404, stop sending pages" pause.
    await chrome.storage.local.set({ hosts, hostsUpdatedAt: Date.now(), captureStopped: {} });
    return { ok: true, hosts };
  } catch (error) {
    return { ok: false, reason: error?.message || "network-error" };
  }
}

// ---------------------------------------------------------------------------
// Cookies
// ---------------------------------------------------------------------------

const inFlightCaptures = new Map();

/** Reads+POSTs cookies for one host, serialized per host to avoid burst duplicates. */
async function capture(host, { force = false } = {}) {
  if (!host || typeof host !== "string") {
    return { ok: false, reason: "no-host" };
  }
  const key = host.trim().toLowerCase();
  if (!key) {
    return { ok: false, reason: "no-host" };
  }
  const existing = inFlightCaptures.get(key);
  if (existing) {
    if (!force) return existing;
    await existing.catch(() => {});
  }
  const run = captureImpl(key, { force }).finally(() => {
    if (inFlightCaptures.get(key) === run) {
      inFlightCaptures.delete(key);
    }
  });
  inFlightCaptures.set(key, run);
  return run;
}

/** Reads+POSTs cookies for one host. Throttled unless `force` or cf_clearance changed. */
async function captureImpl(host, { force = false } = {}) {
  if (!host) {
    return { ok: false, reason: "no-host" };
  }
  const { instanceUrl, token } = await getSettings();
  if (!instanceUrl) {
    return { ok: false, reason: "no-instance-url" };
  }
  // A host the server lists as capture-only never gets its cookies sent.
  const entry = (await loadHosts()).find((candidate) => candidate.host === host);
  if (!entry || !entry.cookie) {
    return { ok: false, reason: "not-a-cookie-host", host };
  }

  const cookies = await chrome.cookies.getAll({ domain: host });
  if (cookies.length === 0) {
    return { ok: false, reason: "no-cookies", host };
  }

  const { lastCapture = {} } = await chrome.storage.local.get(["lastCapture"]);
  const previous = lastCapture[host];
  const currentClearance = cfClearanceValue(cookies);
  if (!force && previous) {
    const isFresh = Date.now() - previous.at < CAPTURE_THROTTLE_MS;
    const isUnchanged = previous.cfClearance === currentClearance;
    if (isFresh && isUnchanged) {
      return { ok: true, reason: "throttled", host };
    }
  }

  const cookie = buildCookieHeader(cookies);
  const userAgent = typeof navigator !== "undefined" ? navigator.userAgent : "";

  try {
    const response = await fetch(apiUrl(instanceUrl, "/api/plugins/credentials"), {
      method: "POST",
      headers: authHeaders(token),
      body: JSON.stringify({ host, cookie, userAgent }),
      signal: AbortSignal.timeout(POST_TIMEOUT_MS),
    });
    if (!response.ok) {
      console.warn(`[Kiri] credential ingest failed for ${host}: HTTP ${response.status}`);
      return { ok: false, reason: `http-${response.status}`, host };
    }
    await withStorageLock(async () => {
      const { lastCapture: latest = {} } = await chrome.storage.local.get(["lastCapture"]);
      latest[host] = { at: Date.now(), cfClearance: currentClearance };
      await chrome.storage.local.set({ lastCapture: latest });
    });
    return { ok: true, host, count: cookies.length };
  } catch (error) {
    console.warn(`[Kiri] credential ingest error for ${host}: ${error.message}`);
    return { ok: false, reason: error?.message || "network-error", host };
  }
}

/** Refreshes the host list, then sends cookies for every granted cookie host. */
async function refreshAndCaptureGranted() {
  const result = await fetchHosts();
  if (!result.ok) return result;
  const granted = await grantedHostsOf(result.hosts);
  const grantedSet = new Set(granted);
  const results = [];
  for (const entry of result.hosts) {
    if (entry.cookie && grantedSet.has(entry.host)) {
      results.push(await capture(entry.host));
    }
  }
  return { ok: true, hosts: result.hosts, granted, results };
}

async function captureForMatchedHost(hostname) {
  const hosts = await loadHosts();
  const cookieHosts = hosts.filter((entry) => entry.cookie).map((entry) => entry.host);
  const matched = matchKnownHost(hostname, cookieHosts);
  if (!matched) return;
  if (await chrome.permissions.contains({ origins: cookieOrigins(matched) })) {
    void capture(matched);
  }
}

// ---------------------------------------------------------------------------
// Pages (capture mode)
// ---------------------------------------------------------------------------

/**
 * Injected into the page (isolated world) — must stay self-contained. Reads
 * the URL and the serialized DOM in one go, so the URL the HTML is sent under
 * is the URL it came from even if the tab was navigating.
 */
function readPageForKiri(maxChars) {
  const root = document.documentElement;
  const doctype = document.doctype
    ? `${new XMLSerializer().serializeToString(document.doctype)}\n`
    : "";
  const html = root ? doctype + root.outerHTML : "";
  if (html.length > maxChars) {
    return { url: location.href, title: document.title, tooLarge: true };
  }
  return { url: location.href, title: document.title, html };
}

async function sha256Hex(bytes) {
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function isInCooldown(key) {
  const { pageSent = {} } = await chrome.storage.session.get(["pageSent"]);
  const previous = pageSent[key];
  return Boolean(previous && Date.now() - previous.at < PAGE_COOLDOWN_MS);
}

/**
 * Atomically decides whether this page should go out, and if so records the
 * attempt (which starts the cooldown). Called only after the challenge and
 * size checks, so a challenge page never blocks the real page that replaces
 * it at the same URL.
 */
function claimPageSend(key, hash, force) {
  return withStorageLock(async () => {
    const now = Date.now();
    const { pageSent = {} } = await chrome.storage.session.get(["pageSent"]);
    const log = pruneSentLog(pageSent, now, {
      maxAgeMs: PAGE_HASH_WINDOW_MS,
      maxEntries: PAGE_SENT_LOG_MAX,
    });
    const previous = log[key];
    if (!force && previous) {
      if (now - previous.at < PAGE_COOLDOWN_MS) return "cooldown";
      if (previous.ok && previous.hash === hash) return "unchanged";
    }
    log[key] = { at: now, hash, ok: false };
    await chrome.storage.session.set({ pageSent: log });
    return null;
  });
}

function markPageAccepted(key, hash) {
  return withStorageLock(async () => {
    const { pageSent = {} } = await chrome.storage.session.get(["pageSent"]);
    if (pageSent[key]?.hash === hash) {
      pageSent[key] = { ...pageSent[key], ok: true };
      await chrome.storage.session.set({ pageSent });
    }
  });
}

/** Remembers the latest result per host for the popup (no URL, no HTML). */
function recordPageResult(host, result) {
  return withStorageLock(async () => {
    const { lastPage = {}, captureStopped = {} } = await chrome.storage.local.get([
      "lastPage",
      "captureStopped",
    ]);
    lastPage[host] = { at: Date.now(), ...result };
    // 404: no capture plugin handles this host (any more) — stop automatic
    // sends until the host list next refreshes. Any accepted send lifts it.
    if (result.status === 404) {
      captureStopped[host] = true;
    } else if (result.ok) {
      delete captureStopped[host];
    }
    await chrome.storage.local.set({ lastPage, captureStopped });
  });
}

async function postPage(instanceUrl, token, url, html) {
  const response = await fetch(apiUrl(instanceUrl, "/api/plugins/captures"), {
    method: "POST",
    headers: authHeaders(token),
    body: JSON.stringify({
      url,
      html,
      capturedAt: new Date().toISOString(),
      userAgent: typeof navigator !== "undefined" ? navigator.userAgent : "",
    }),
    signal: AbortSignal.timeout(POST_TIMEOUT_MS),
  });
  if (!response.ok) {
    return { ok: false, reason: `http-${response.status}`, status: response.status };
  }
  // A 200 that isn't Kiri's capture answer (a proxy page, an older server's
  // catch-all) is not an acceptance.
  const data = await response.json().catch(() => null);
  if (!data || typeof data !== "object" || !("matched" in data)) {
    return { ok: false, reason: "invalid-response" };
  }
  const matched = data.matched === "series" || data.matched === "chapter" ? data.matched : null;
  return {
    ok: true,
    matched,
    seriesTitle: typeof data.seriesTitle === "string" ? data.seriesTitle.slice(0, 200) : null,
    queued: Boolean(data.queued),
  };
}

/**
 * Reads the page in `target` and sends it to Kiri.
 *
 * `auto` (a navigation event): silent skips (cooldown, unchanged, challenge)
 * aren't recorded. `force` (the popup's "Send this page"): bypasses the
 * cooldown and the unchanged-hash check, and every outcome is recorded.
 * `expectedHost` pins the host the navigation event was for.
 */
async function sendPage(target, { force = false, auto = false, expectedHost = null } = {}) {
  const { instanceUrl, token } = await getSettings();
  if (!instanceUrl) {
    return { ok: false, reason: "no-instance-url" };
  }

  let page;
  try {
    const [injection] = await chrome.scripting.executeScript({
      target,
      func: readPageForKiri,
      args: [MAX_CAPTURE_HTML_BYTES],
    });
    page = injection?.result;
  } catch (error) {
    // No grant and no activeTab, the tab closed, or the document went away.
    return { ok: false, reason: "no-access", detail: error?.message || "" };
  }
  if (!page || typeof page.url !== "string") {
    return { ok: false, reason: "no-page" };
  }

  // Re-check against the URL the HTML actually came from (navigation race).
  const entry = captureEntryForUrl(page.url, await loadHosts());
  const kind = entry ? matchCapturePage(entry, page.url) : null;
  if (!entry || !kind || (expectedHost && entry.host !== expectedHost)) {
    return { ok: false, reason: "not-a-capture-page" };
  }

  // Every outcome of a manual send is shown in the popup; for automatic sends
  // only real results (and a too-large page) are, not the quiet skips.
  const finish = async (result, { record = !auto } = {}) => {
    if (record) {
      await recordPageResult(entry.host, { ...result, kind });
    }
    return { ...result, host: entry.host, kind };
  };

  if (looksLikeChallengePage(page)) {
    return finish({ ok: false, reason: "challenge" });
  }
  if (page.tooLarge) {
    return finish({ ok: false, reason: "too-large" }, { record: true });
  }
  if (typeof page.html !== "string" || page.html === "") {
    return finish({ ok: false, reason: "no-page" });
  }
  const bytes = new TextEncoder().encode(page.html);
  if (bytes.byteLength > MAX_CAPTURE_HTML_BYTES) {
    return finish({ ok: false, reason: "too-large" }, { record: true });
  }

  // Dedupe on the URL as Kiri will store it (e.g. pg-N stripped); send the raw one.
  const key = captureDedupeKey(page.url, entry.capture.normalize);
  const hash = await sha256Hex(bytes);
  const skip = await claimPageSend(key, hash, force);
  if (skip) {
    return finish({ ok: true, reason: skip, skipped: true });
  }

  let result;
  try {
    result = await postPage(instanceUrl, token, page.url, page.html);
  } catch (error) {
    console.warn(`[Kiri] page capture error for ${entry.host}: ${error?.message}`);
    result = { ok: false, reason: "network-error", detail: error?.message || "" };
  }
  if (result.ok) {
    await markPageAccepted(key, hash);
  } else {
    console.warn(`[Kiri] page capture failed for ${entry.host}: ${result.reason}`);
  }
  return finish(result, { record: true });
}

/**
 * The automatic-send checks for a document the user is looking at: a capture
 * page on a granted host with auto-send on, not paused by a 404, not in
 * cooldown. Returns the entry, or null to skip.
 */
async function autoCaptureEntry(url) {
  if (typeof url !== "string" || url.length > MAX_CAPTURE_URL_LENGTH) return null;
  const entry = captureEntryForUrl(url, await loadHosts());
  if (!entry || !matchCapturePage(entry, url)) return null;

  const { captureAuto = {}, captureStopped = {} } = await chrome.storage.local.get([
    "captureAuto",
    "captureStopped",
  ]);
  if (captureAuto[entry.host] === false || captureStopped[entry.host]) return null;
  if (!(await chrome.permissions.contains({ origins: captureOrigins(entry.host) }))) return null;
  // Cheap pre-check so a reload doesn't even inject; claimPageSend re-checks.
  if (await isInCooldown(captureDedupeKey(url, entry.capture.normalize))) return null;
  return entry;
}

async function autoSend(details) {
  const entry = await autoCaptureEntry(details.url);
  if (!entry) return;
  // Pin the exact document the event was for when Chrome tells us which one.
  const target = details.documentId
    ? { tabId: details.tabId, documentIds: [details.documentId] }
    : { tabId: details.tabId, frameIds: [0] };
  await sendPage(target, { auto: true, expectedHost: entry.host });
}

// ---------------------------------------------------------------------------
// Guided batch capture (user-started sequential capture in one visible tab)
// ---------------------------------------------------------------------------

let batchTimer = null;

function clearBatchTimer() {
  if (batchTimer !== null) {
    clearTimeout(batchTimer);
    batchTimer = null;
  }
}

async function getBatch() {
  const { captureBatch = null } = await chrome.storage.session.get(["captureBatch"]);
  return captureBatch;
}

async function setBatch(batch) {
  if (batch) {
    await chrome.storage.session.set({ captureBatch: batch });
  } else {
    await chrome.storage.session.remove(["captureBatch"]);
  }
  await updateBatchBadge(batch);
}

async function updateBatchBadge(batch) {
  try {
    if (!batch) {
      await chrome.action.setBadgeText({ text: "" });
      return;
    }
    const text = batch.total < 100 ? `${batch.completed}/${batch.total}` : String(batch.completed);
    await chrome.action.setBadgeBackgroundColor({ color: "#6366f1" });
    await chrome.action.setBadgeText({ text });
  } catch {
    // Badge updates are purely cosmetic.
  }
}

async function recordBatchOutcome(host, outcome) {
  await withStorageLock(async () => {
    const { lastBatch = {} } = await chrome.storage.local.get(["lastBatch"]);
    lastBatch[host] = { ...outcome, at: Date.now() };
    await chrome.storage.local.set({ lastBatch });
  });
}

async function stopBatch(reason, message = null) {
  clearBatchTimer();
  await chrome.alarms.clear(BATCH_WATCHDOG_ALARM).catch(() => {});
  const batch = await getBatch();
  if (!batch) return { ok: true, stopped: false };
  await setBatch(null);
  const finished = reason === "done";
  await recordBatchOutcome(batch.host, {
    ok: finished,
    reason,
    message,
    seriesTitle: batch.seriesTitle,
    completed: batch.completed,
    total: batch.total,
  });
  return { ok: true, stopped: true, completed: batch.completed, total: batch.total, reason };
}

/** GET /api/plugins/captures/pending?url=… */
async function fetchPendingChapters(rawUrl) {
  const { instanceUrl, token } = await getSettings();
  if (!instanceUrl) return { ok: false, reason: "no-instance-url" };
  try {
    const query = `?url=${encodeURIComponent(rawUrl)}`;
    const response = await fetch(apiUrl(instanceUrl, `/api/plugins/captures/pending${query}`), {
      headers: authHeaders(token),
      signal: AbortSignal.timeout(HOSTS_TIMEOUT_MS),
    });
    if (!response.ok) {
      return { ok: false, reason: `http-${response.status}` };
    }
    const data = await response.json().catch(() => null);
    if (!data || typeof data !== "object") {
      return { ok: false, reason: "invalid-response" };
    }
    return {
      ok: true,
      matched: Boolean(data.matched),
      seriesId: typeof data.seriesId === "string" ? data.seriesId : null,
      seriesTitle: typeof data.seriesTitle === "string" ? data.seriesTitle : null,
      seriesUrl: typeof data.seriesUrl === "string" ? data.seriesUrl : null,
      awaitingCount: typeof data.awaitingCount === "number" ? data.awaitingCount : 0,
      capturedPendingCount:
        typeof data.capturedPendingCount === "number" ? data.capturedPendingCount : 0,
      chapters: Array.isArray(data.chapters) ? data.chapters : [],
    };
  } catch (error) {
    return { ok: false, reason: error?.message || "network-error" };
  }
}

async function openNextChapter(tabId, tabUrl) {
  const hosts = await loadHosts();
  const entry = captureEntryForUrl(tabUrl, hosts);
  if (!entry) return { ok: false, reason: "not-a-capture-page" };
  const pending = await fetchPendingChapters(tabUrl);
  if (!pending.ok) return pending;
  const chapters = filterBatchChapters(pending.chapters, entry, hosts, { limit: 1 });
  const next = chapters[0];
  if (!next) return { ok: false, reason: "no-pending" };
  if (!(await chrome.permissions.contains({ origins: captureOrigins(next.host) }))) {
    return { ok: false, reason: "not-granted", host: next.host };
  }
  await chrome.tabs.update(tabId, { url: next.url });
  return { ok: true, chapter: next };
}

async function navigateBatchNext(initialTabUrl = null) {
  clearBatchTimer();
  const batch = await getBatch();
  if (!batch) return;
  if (batch.queue.length === 0) {
    await stopBatch("done");
    return;
  }

  const [next, ...rest] = batch.queue;
  const hosts = await loadHosts();
  const targetEntry = captureEntryForUrl(next.url, hosts);
  if (!targetEntry || targetEntry.pluginId !== batch.pluginId) {
    await stopBatch("not-a-capture-page", "Next chapter URL is not allowed for this plugin.");
    return;
  }
  if (!(await chrome.permissions.contains({ origins: captureOrigins(targetEntry.host) }))) {
    await stopBatch("not-granted", `Grant ${targetEntry.host} in the popup first.`);
    return;
  }

  const updated = {
    ...batch,
    queue: rest,
    current: next,
    phase: "loading",
    startedStepAt: Date.now(),
    nextStepAt: null,
  };
  await setBatch(updated);

  // If the tab is already sitting on the first queued chapter, capture it directly.
  if (initialTabUrl && sameCapturePage(initialTabUrl, next.url, targetEntry.capture.normalize)) {
    await handleBatchCaptured(batch.tabId, { tabId: batch.tabId, frameIds: [0] }, targetEntry);
    return;
  }

  try {
    await chrome.tabs.update(batch.tabId, { url: next.url });
  } catch {
    await stopBatch("tab-closed", "Stopped — the tab was closed.");
  }
}

async function handleBatchCaptured(tabId, target, entry) {
  const result = await sendPage(target, {
    auto: false,
    force: false,
    expectedHost: entry.host,
  });

  const batch = await getBatch();
  if (!batch || batch.tabId !== tabId || batch.phase !== "loading") return;

  if (result.reason === "challenge") {
    await stopBatch(
      "challenge",
      "Stopped — Cloudflare check detected. Complete it in the tab, then start again.",
    );
    return;
  }
  if (!result.ok) {
    await stopBatch(result.reason || "failed");
    return;
  }

  const completed = batch.completed + 1;
  if (batch.queue.length === 0) {
    await setBatch({ ...batch, completed });
    await stopBatch("done");
    return;
  }

  const delay = nextBatchDelayMs();
  const waiting = {
    ...batch,
    completed,
    phase: "waiting",
    startedStepAt: Date.now(),
    nextStepAt: Date.now() + delay,
  };
  await setBatch(waiting);
  clearBatchTimer();
  batchTimer = setTimeout(() => {
    void navigateBatchNext();
  }, delay);
}

async function startBatch({ tabId, tabUrl, limit = 0 }) {
  if (await getBatch()) {
    return { ok: false, reason: "already-running" };
  }
  const hosts = await loadHosts();
  const entry = captureEntryForUrl(tabUrl, hosts);
  if (!entry) return { ok: false, reason: "not-a-capture-page" };
  if (!(await chrome.permissions.contains({ origins: captureOrigins(entry.host) }))) {
    return { ok: false, reason: "not-granted", host: entry.host };
  }

  const pending = await fetchPendingChapters(tabUrl);
  if (!pending.ok) return pending;
  if (!pending.matched) return { ok: false, reason: "not-matched" };

  const candidates = filterBatchChapters(pending.chapters, entry, hosts, {
    limit: Number.isInteger(limit) && limit > 0 ? limit : 0,
  });
  // Ensure every host we might navigate to is already granted.
  const uniqueHosts = [...new Set(candidates.map((ch) => ch.host))];
  for (const host of uniqueHosts) {
    if (!(await chrome.permissions.contains({ origins: captureOrigins(host) }))) {
      return { ok: false, reason: "not-granted", host };
    }
  }
  if (candidates.length === 0) return { ok: false, reason: "no-pending" };

  const batch = {
    tabId,
    host: entry.host,
    pluginId: entry.pluginId,
    seriesId: pending.seriesId,
    seriesTitle: pending.seriesTitle || entry.pluginName,
    queue: candidates,
    total: candidates.length,
    completed: 0,
    phase: "waiting",
    current: null,
    startedStepAt: Date.now(),
    nextStepAt: null,
  };
  await setBatch(batch);
  await chrome.alarms.create(BATCH_WATCHDOG_ALARM, { periodInMinutes: 1 });
  void navigateBatchNext(tabUrl);
  return { ok: true, total: batch.total, seriesTitle: batch.seriesTitle };
}

async function checkBatchWatchdog() {
  const batch = await getBatch();
  if (!batch) {
    await chrome.alarms.clear(BATCH_WATCHDOG_ALARM).catch(() => {});
    return;
  }
  const now = Date.now();
  if (batch.phase === "waiting" && batch.nextStepAt && now >= batch.nextStepAt) {
    await navigateBatchNext();
    return;
  }
  if (batch.phase === "loading" && now - batch.startedStepAt > BATCH_LOAD_TIMEOUT_MS) {
    await stopBatch("timeout", "Stopped — page took too long to finish loading.");
  }
}

/** Remembers a prerendered capture page; nothing is read until the user opens it. */
function rememberPrerender(documentId) {
  return withStorageLock(async () => {
    const now = Date.now();
    const { prerendered = {} } = await chrome.storage.session.get(["prerendered"]);
    const fresh = Object.entries(prerendered)
      .filter(([, at]) => typeof at === "number" && now - at < PRERENDER_TTL_MS)
      .sort((a, b) => b[1] - a[1])
      .slice(0, PRERENDER_MAX - 1);
    await chrome.storage.session.set({
      prerendered: { ...Object.fromEntries(fresh), [documentId]: now },
    });
  });
}

/** True (once) when `documentId` was a prerendered capture page we remembered. */
function takePrerender(documentId) {
  return withStorageLock(async () => {
    const { prerendered = {} } = await chrome.storage.session.get(["prerendered"]);
    if (!(documentId in prerendered)) return false;
    const fresh = Date.now() - prerendered[documentId] < PRERENDER_TTL_MS;
    delete prerendered[documentId];
    await chrome.storage.session.set({ prerendered });
    return fresh;
  });
}

/**
 * The tab's top-level document. Prefer `frameType`: a prerendered page's
 * outermost frame has a non-zero frameId until it is activated.
 */
function isOutermostFrame(details) {
  return details.frameType ? details.frameType === "outermost_frame" : details.frameId === 0;
}

/** webNavigation.onCompleted: a page finished loading in some tab. */
async function onNavigationCompleted(details) {
  if (!isOutermostFrame(details) || details.tabId < 0) return;
  if (typeof details.url !== "string" || details.url.length > MAX_CAPTURE_URL_LENGTH) return;
  if (details.documentLifecycle === "prerender") {
    // Chrome loaded this speculatively; the user hasn't opened it. If they do,
    // onCompleted won't fire again — onCommitted (activation) will.
    if (!details.documentId) return;
    const hosts = await loadHosts();
    const entry = captureEntryForUrl(details.url, hosts);
    if (entry && matchCapturePage(entry, details.url)) {
      await rememberPrerender(details.documentId);
    }
    return;
  }
  // Main frame of a visible tab only — cached/unloading documents aren't new loads.
  if (details.frameId !== 0) return;
  if (details.documentLifecycle && details.documentLifecycle !== "active") return;

  // If a user-started batch capture owns this tab, hand the navigation to it.
  const batch = await getBatch();
  if (batch && batch.tabId === details.tabId) {
    const hosts = await loadHosts();
    const targetEntry = captureEntryForUrl(details.url, hosts);
    const matchesCurrent =
      batch.current &&
      targetEntry &&
      targetEntry.pluginId === batch.pluginId &&
      sameCapturePage(details.url, batch.current.url, targetEntry.capture.normalize);

    if (batch.phase === "loading" && matchesCurrent) {
      const target = details.documentId
        ? { tabId: details.tabId, documentIds: [details.documentId] }
        : { tabId: details.tabId, frameIds: [0] };
      await handleBatchCaptured(details.tabId, target, targetEntry);
      return;
    }
    // Ignore secondary loads of the chapter we just finished during the pause;
    // any navigation elsewhere means the user took control of the tab.
    if (batch.phase === "waiting" && matchesCurrent) {
      return;
    }
    await stopBatch("navigated-away", "Stopped — tab navigated to a different page.");
  }

  await autoSend(details);
}

/** webNavigation.onCommitted: catches a remembered prerendered page being activated. */
async function onNavigationCommitted(details) {
  if (details.frameId !== 0 || details.tabId < 0 || !details.documentId) return;
  if (details.documentLifecycle !== "active") return;
  if (!(await takePrerender(details.documentId))) return;
  await autoSend(details);
}

// ---------------------------------------------------------------------------
// Event wiring (top level, so a suspended worker is woken for these events)
// ---------------------------------------------------------------------------

chrome.runtime.onInstalled.addListener(() => {
  chrome.alarms.create(ALARM_NAME, { periodInMinutes: ALARM_PERIOD_MINUTES });
  void refreshAndCaptureGranted();
});

chrome.runtime.onStartup.addListener(() => {
  void refreshAndCaptureGranted();
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === ALARM_NAME) {
    void refreshAndCaptureGranted();
  } else if (alarm.name === BATCH_WATCHDOG_ALARM) {
    void checkBatchWatchdog();
  }
});

chrome.tabs.onRemoved.addListener((tabId) => {
  void (async () => {
    const batch = await getBatch();
    if (batch && batch.tabId === tabId) {
      await stopBatch("tab-closed", "Stopped — the tab was closed.");
    }
  })();
});

// A cookie for a granted host changed (new value, or a fresh cf_clearance
// after solving a challenge) — capture() itself decides whether this is
// worth a re-send (throttled unless cf_clearance changed).
chrome.cookies.onChanged.addListener((changeInfo) => {
  if (changeInfo.removed) return;
  void captureForMatchedHost(changeInfo.cookie.domain.replace(/^\./, ""));
});

// A tab finished loading a page on a granted host — the most reliable
// signal that a challenge may have just been solved there.
chrome.tabs.onUpdated.addListener((_tabId, changeInfo, tab) => {
  if (changeInfo.status !== "complete" || !tab.url) return;
  let hostname;
  try {
    hostname = new URL(tab.url).hostname;
  } catch {
    return;
  }
  void captureForMatchedHost(hostname);
});

// Capture mode: the user loaded a page. Filtered to https so the worker isn't
// woken for every other navigation; everything else is checked in the handler.
chrome.webNavigation.onCompleted.addListener(
  (details) => {
    onNavigationCompleted(details).catch((error) => {
      console.warn(`[Kiri] page capture skipped: ${error?.message || error}`);
    });
  },
  { url: [{ schemes: ["https"] }] },
);

// A prerendered page the user just opened (activation commits it into the tab).
chrome.webNavigation.onCommitted.addListener(
  (details) => {
    onNavigationCommitted(details).catch((error) => {
      console.warn(`[Kiri] page capture skipped: ${error?.message || error}`);
    });
  },
  { url: [{ schemes: ["https"] }] },
);

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!message || typeof message !== "object") return false;

  if (message.type === "kiri-refresh") {
    refreshAndCaptureGranted()
      .then(sendResponse)
      .catch((error) => sendResponse({ ok: false, reason: error?.message || "internal-error" }));
    return true;
  }

  if (message.type === "kiri-capture") {
    capture(message.host, { force: Boolean(message.force) })
      .then(sendResponse)
      .catch((error) => sendResponse({ ok: false, reason: error?.message || "internal-error" }));
    return true;
  }

  // Popup "Send this page": the active tab's main frame. Works through the
  // site grant or, before one exists, the activeTab grant the toolbar click
  // gave us for this tab.
  if (message.type === "kiri-send-page") {
    if (!Number.isInteger(message.tabId)) {
      sendResponse({ ok: false, reason: "no-page" });
      return false;
    }
    sendPage({ tabId: message.tabId, frameIds: [0] }, { force: true })
      .then(sendResponse)
      .catch((error) => sendResponse({ ok: false, reason: error?.message || "internal-error" }));
    return true;
  }

  if (message.type === "kiri-pending") {
    if (typeof message.url !== "string" || !message.url) {
      sendResponse({ ok: false, reason: "no-page" });
      return false;
    }
    fetchPendingChapters(message.url)
      .then(sendResponse)
      .catch((error) => sendResponse({ ok: false, reason: error?.message || "internal-error" }));
    return true;
  }

  if (message.type === "kiri-open-next") {
    if (!Number.isInteger(message.tabId) || typeof message.url !== "string") {
      sendResponse({ ok: false, reason: "no-page" });
      return false;
    }
    openNextChapter(message.tabId, message.url)
      .then(sendResponse)
      .catch((error) => sendResponse({ ok: false, reason: error?.message || "internal-error" }));
    return true;
  }

  if (message.type === "kiri-batch-start") {
    if (!Number.isInteger(message.tabId) || typeof message.url !== "string") {
      sendResponse({ ok: false, reason: "no-page" });
      return false;
    }
    startBatch({ tabId: message.tabId, tabUrl: message.url, limit: message.limit })
      .then(sendResponse)
      .catch((error) => sendResponse({ ok: false, reason: error?.message || "internal-error" }));
    return true;
  }

  if (message.type === "kiri-batch-stop") {
    stopBatch("user-stopped", "Stopped.")
      .then(sendResponse)
      .catch((error) => sendResponse({ ok: false, reason: error?.message || "internal-error" }));
    return true;
  }

  if (message.type === "kiri-status") {
    (async () => {
      const {
        instanceUrl,
        token,
        lastCapture = {},
        lastPage = {},
        lastBatch = {},
        captureAuto = {},
        captureStopped = {},
      } = await chrome.storage.local.get([
        "instanceUrl",
        "token",
        "lastCapture",
        "lastPage",
        "lastBatch",
        "captureAuto",
        "captureStopped",
      ]);
      const batch = await getBatch();
      const hosts = await loadHosts();
      const granted = await grantedHostsOf(hosts);
      sendResponse({
        instanceUrl,
        token,
        hosts,
        granted,
        lastCapture,
        lastPage,
        lastBatch,
        batch,
        captureAuto,
        captureStopped,
      });
    })().catch((error) => sendResponse({ ok: false, reason: error?.message || "internal-error" }));
    return true;
  }

  return false;
});
