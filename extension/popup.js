import { captureEntryForUrl, matchCapturePage, originsForEntry } from "./capture.js";
import { matchKnownHost } from "./cookies.js";

const statusEl = document.getElementById("status");
const hostsListEl = document.getElementById("hostsList");
const currentHostEl = document.getElementById("currentHost");
const currentSubEl = document.getElementById("currentSub");
const currentActionBtn = document.getElementById("currentAction");
const batchCardEl = document.getElementById("batchCard");

// What the current-tab button does right now: send this page, send this
// site's cookies, or nothing. Set by renderCurrentTab().
let currentAction = null;
let currentTab = null;
let pendingInfo = null;
let selectedBatchLimit = "10";

function formatLastCapture(entry) {
  if (!entry) return "never";
  const seconds = Math.round((Date.now() - entry.at) / 1000);
  if (seconds < 60) return "just now";
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.round(hours / 24);
  return `${days}d ago`;
}

const PAGE_FAILURES = {
  "http-401": "Kiri rejected the extension token — check Options.",
  "http-404": "Kiri has no capture plugin for this site. Paused until the site list refreshes.",
  "http-413": "Page too large for Kiri.",
  "http-422": "Kiri doesn't accept this as a series or chapter page.",
  "http-429": "Kiri is busy with pages — try again in a minute.",
  "http-507": "Kiri's page storage is full.",
  "too-large": "Page is over 5 MB — not sent.",
  challenge: "Cloudflare check or error page — not sent. Finish the check, then send again.",
  "not-a-capture-page": "Not a series or chapter page.",
  "no-access": "Can't read this tab — reopen this popup on the page, or Grant the site.",
  "no-page": "No page to send.",
  "no-instance-url": "Not configured — set your Kiri instance in Options.",
  "network-error": "Couldn't reach Kiri.",
  "invalid-response": "Kiri's answer wasn't understood — is the server up to date?",
};

/** A page-send result as one line for the popup: `{ text, tone: "ok" | "err" | "" }`. */
function describePageResult(result) {
  if (!result) return { text: "No answer from the extension.", tone: "err" };
  if (result.skipped) {
    const text =
      result.reason === "cooldown" ? "Sent less than a minute ago." : "Unchanged since last send.";
    return { text, tone: "" };
  }
  if (result.ok) {
    const queued = result.queued ? ", sync queued" : ", saved";
    if (result.matched === "series") {
      return { text: `${result.seriesTitle || "Series"} — series page${queued}`, tone: "ok" };
    }
    if (result.matched === "chapter") {
      const prefix = result.seriesTitle ? `${result.seriesTitle} — chapter` : "Chapter";
      return { text: `${prefix} page${queued}`, tone: "ok" };
    }
    return { text: "Not matched to a series in Kiri", tone: "" };
  }
  const known = PAGE_FAILURES[result.reason];
  if (known) return { text: known, tone: "err" };
  if (/^http-\d+$/.test(result.reason || "")) {
    return { text: `Kiri answered HTTP ${result.reason.slice(5)}.`, tone: "err" };
  }
  return { text: `Failed: ${result.reason || "unknown"}.`, tone: "err" };
}

// Must run from a direct user gesture (a button's click handler, before any
// other await) — chrome.permissions.request() rejects a call that isn't.
async function grantEntry(entry) {
  return chrome.permissions.request({ origins: originsForEntry(entry) });
}

async function getCurrentTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab?.url) return null;
  try {
    return { id: tab.id, url: tab.url, hostname: new URL(tab.url).hostname };
  } catch {
    return null;
  }
}

function setStatus(text, tone) {
  statusEl.textContent = text;
  statusEl.className = `status${tone ? ` ${tone}` : ""}`;
}

function renderCurrentTab(status) {
  const hosts = status?.hosts ?? [];
  currentHostEl.textContent = currentTab?.hostname || "(no page)";
  currentSubEl.textContent = "";
  currentAction = null;
  currentActionBtn.textContent = "Send cookies";
  currentActionBtn.disabled = true;
  if (!currentTab) return;

  const captureEntry = captureEntryForUrl(currentTab.url, hosts);
  if (captureEntry) {
    const kind = matchCapturePage(captureEntry, currentTab.url);
    currentActionBtn.textContent = "Send this page";
    currentSubEl.textContent = kind
      ? `${kind === "series" ? "Series" : "Chapter"} page · ${captureEntry.pluginName}`
      : "Not a series or chapter page";
    if (kind && status?.instanceUrl) {
      currentAction = { type: "page", entry: captureEntry };
      currentActionBtn.disabled = false;
    }
    return;
  }

  const cookieHosts = hosts.filter((entry) => entry.cookie).map((entry) => entry.host);
  const matched = matchKnownHost(currentTab.hostname, cookieHosts);
  if (matched) {
    currentAction = { type: "cookie", entry: hosts.find((entry) => entry.host === matched) };
    currentActionBtn.disabled = false;
  } else {
    currentSubEl.textContent = "Not a site your plugins use";
  }
}

function metaLine(text, tone) {
  const meta = document.createElement("span");
  meta.className = `host-meta${tone ? ` ${tone}` : ""}`;
  meta.textContent = text;
  return meta;
}

function autoSendToggle(entry, enabled) {
  const label = document.createElement("label");
  label.className = "toggle";
  const checkbox = document.createElement("input");
  checkbox.type = "checkbox";
  checkbox.checked = enabled;
  checkbox.addEventListener("change", async () => {
    const { captureAuto = {} } = await chrome.storage.local.get(["captureAuto"]);
    if (checkbox.checked) {
      delete captureAuto[entry.host];
    } else {
      captureAuto[entry.host] = false;
    }
    await chrome.storage.local.set({ captureAuto });
  });
  label.append(checkbox, document.createTextNode("Send pages automatically"));
  return label;
}

async function sendCookies(host) {
  const result = await chrome.runtime.sendMessage({ type: "kiri-capture", host, force: true });
  if (!result?.ok && result?.reason !== "throttled") {
    return `Sending cookies for ${host} failed: ${result?.reason || "unknown"}.`;
  }
  return null;
}

const BATCH_OUTCOME_TTL_MS = 10 * 60 * 1000;

function formatChapterLabel(chapter) {
  if (!chapter) return "chapter";
  const prefix =
    chapter.number !== null && chapter.number !== undefined ? `Ch. ${chapter.number} · ` : "";
  return `${prefix}${chapter.title || "Chapter"}`;
}

function renderBatchCard(status) {
  batchCardEl.innerHTML = "";
  const batch = status?.batch ?? null;

  // 1. Active auto-capture batch (shown regardless of which tab the user is looking at).
  if (batch) {
    batchCardEl.hidden = false;
    const title = document.createElement("div");
    title.className = "batch-title";
    title.textContent = `Auto-capturing · ${batch.seriesTitle || batch.host}`;
    batchCardEl.append(title);

    const sub = document.createElement("div");
    sub.className = "batch-sub";
    const stepText =
      batch.phase === "loading"
        ? `Loading ${formatChapterLabel(batch.current)}…`
        : "Pausing briefly before the next chapter…";
    sub.textContent = `${batch.completed} / ${batch.total} captured · ${stepText}`;
    batchCardEl.append(sub);

    const bar = document.createElement("div");
    bar.className = "batch-progress";
    const fill = document.createElement("div");
    fill.className = "batch-progress-fill";
    const pct =
      batch.total > 0 ? Math.min(100, Math.round((batch.completed / batch.total) * 100)) : 0;
    fill.style.width = `${pct}%`;
    bar.append(fill);
    batchCardEl.append(bar);

    const actions = document.createElement("div");
    actions.className = "batch-actions";
    const stopBtn = document.createElement("button");
    stopBtn.type = "button";
    stopBtn.className = "small danger";
    stopBtn.textContent = "Stop";
    stopBtn.addEventListener("click", async () => {
      stopBtn.disabled = true;
      await chrome.runtime.sendMessage({ type: "kiri-batch-stop" });
      await render();
    });
    actions.append(stopBtn);
    batchCardEl.append(actions);
    return;
  }

  // 2. Idle on a granted capture page with waiting chapters (or a recent batch outcome).
  const hosts = status?.hosts ?? [];
  const granted = new Set(status?.granted ?? []);
  const captureEntry = currentTab ? captureEntryForUrl(currentTab.url, hosts) : null;
  const isGranted = captureEntry ? granted.has(captureEntry.host) : false;
  const recentOutcome =
    captureEntry && status?.lastBatch?.[captureEntry.host]
      ? status.lastBatch[captureEntry.host]
      : null;
  const showRecentOutcome = recentOutcome && Date.now() - recentOutcome.at < BATCH_OUTCOME_TTL_MS;

  const hasWaiting =
    isGranted && pendingInfo?.ok && pendingInfo.matched && pendingInfo.awaitingCount > 0;

  if (!hasWaiting && !showRecentOutcome) {
    batchCardEl.hidden = true;
    return;
  }

  batchCardEl.hidden = false;

  if (hasWaiting) {
    const title = document.createElement("div");
    title.className = "batch-title";
    const count = pendingInfo.awaitingCount;
    title.textContent = `${pendingInfo.seriesTitle || captureEntry.pluginName} · ${count} chapter${count === 1 ? "" : "s"} waiting`;
    batchCardEl.append(title);

    const nextChapter = pendingInfo.chapters?.[0];
    if (nextChapter) {
      const nextLine = document.createElement("div");
      nextLine.className = "batch-sub";
      nextLine.textContent = `Next: ${formatChapterLabel(nextChapter)}`;
      batchCardEl.append(nextLine);
    }

    const actions = document.createElement("div");
    actions.className = "batch-actions";

    const openNextBtn = document.createElement("button");
    openNextBtn.type = "button";
    openNextBtn.className = "small secondary";
    openNextBtn.textContent = "Open next";
    openNextBtn.addEventListener("click", async () => {
      if (!currentTab) return;
      openNextBtn.disabled = true;
      const result = await chrome.runtime.sendMessage({
        type: "kiri-open-next",
        tabId: currentTab.id,
        url: currentTab.url,
      });
      if (!result?.ok) {
        setStatus(`Couldn't open next chapter: ${result?.reason || "unknown"}.`, "err");
        openNextBtn.disabled = false;
      } else {
        window.close();
      }
    });

    const select = document.createElement("select");
    select.className = "batch-select";
    select.setAttribute("aria-label", "Chapters to capture");
    const cap = Math.min(count, pendingInfo.chapters?.length || count);
    const options = [
      { value: "5", label: "5 ch" },
      { value: "10", label: "10 ch" },
      { value: "25", label: "25 ch" },
      { value: "50", label: "50 ch" },
      { value: "0", label: count > cap ? `Next ${cap}` : `All (${cap})` },
    ];
    for (const opt of options) {
      const el = document.createElement("option");
      el.value = opt.value;
      el.textContent = opt.label;
      if (opt.value === selectedBatchLimit) el.selected = true;
      select.append(el);
    }
    select.addEventListener("change", () => {
      selectedBatchLimit = select.value;
    });

    const startBtn = document.createElement("button");
    startBtn.type = "button";
    startBtn.className = "small";
    startBtn.textContent = "Auto-capture";
    startBtn.addEventListener("click", async () => {
      if (!currentTab) return;
      startBtn.disabled = true;
      const limit = Number(select.value) || 0;
      const result = await chrome.runtime.sendMessage({
        type: "kiri-batch-start",
        tabId: currentTab.id,
        url: currentTab.url,
        limit,
      });
      if (!result?.ok) {
        const msg =
          result?.reason === "not-granted"
            ? `Grant ${result.host || captureEntry.host} first.`
            : `Couldn't start auto-capture: ${result?.reason || "unknown"}.`;
        setStatus(msg, "err");
      }
      await render();
    });

    actions.append(openNextBtn, select, startBtn);
    batchCardEl.append(actions);

    const note = document.createElement("div");
    note.className = "batch-sub";
    note.textContent =
      "Steps through this tab with a 3–6 s pause per chapter. Stops on Cloudflare checks or if you navigate away.";
    batchCardEl.append(note);
  }

  if (showRecentOutcome) {
    const line = document.createElement("div");
    line.className = `batch-sub ${recentOutcome.ok ? "ok" : "err"}`;
    if (recentOutcome.ok) {
      line.textContent = `Done (${formatLastCapture(recentOutcome)}): captured ${recentOutcome.completed}/${recentOutcome.total} chapters of ${recentOutcome.seriesTitle || "series"}.`;
    } else {
      const detail =
        recentOutcome.message ||
        PAGE_FAILURES[recentOutcome.reason] ||
        `Stopped (${recentOutcome.reason || "error"}).`;
      line.textContent = `${detail} (${recentOutcome.completed}/${recentOutcome.total} captured)`;
    }
    batchCardEl.append(line);
  }
}

async function refreshPending(status) {
  pendingInfo = null;
  if (!currentTab || !status?.instanceUrl || status?.batch) return;
  const hosts = status.hosts ?? [];
  const granted = new Set(status.granted ?? []);
  const entry = captureEntryForUrl(currentTab.url, hosts);
  if (!entry || !granted.has(entry.host) || !matchCapturePage(entry, currentTab.url)) return;
  try {
    pendingInfo = await chrome.runtime.sendMessage({
      type: "kiri-pending",
      url: currentTab.url,
    });
  } catch {
    pendingInfo = null;
  }
}

async function render() {
  const status = await chrome.runtime.sendMessage({ type: "kiri-status" });
  hostsListEl.innerHTML = "";

  if (!status || !status.instanceUrl) {
    setStatus("Not configured — open Options to set your Kiri instance and token.", "err");
  } else if (status.hosts.length === 0) {
    setStatus(`Connected to ${status.instanceUrl}. No plugins need your browser yet.`, "ok");
  } else {
    setStatus(
      `Connected to ${status.instanceUrl}. ${status.hosts.length} site(s) registered.`,
      "ok",
    );
  }

  renderCurrentTab(status);
  await refreshPending(status);
  renderBatchCard(status);

  if (!status?.hosts?.length) {
    const empty = document.createElement("p");
    empty.className = "empty";
    empty.textContent = "Install a plugin on your Kiri instance to see sites here.";
    hostsListEl.appendChild(empty);
    return;
  }

  const granted = new Set(status.granted ?? []);
  for (const entry of status.hosts) {
    const isGranted = granted.has(entry.host);
    const uses = [entry.cookie && "cookies", entry.capture && "pages"].filter(Boolean).join(" + ");

    const row = document.createElement("div");
    row.className = "host-row";

    const top = document.createElement("div");
    top.className = "host-top";
    const dot = document.createElement("span");
    dot.className = `dot${isGranted ? "" : " off"}`;
    const label = document.createElement("span");
    label.className = "host-label";
    label.textContent = entry.host;
    top.append(dot, label);
    row.append(top);

    row.append(metaLine(`${entry.pluginName} · ${uses}${isGranted ? "" : " · not granted"}`));

    if (entry.capture) {
      const last = status.lastPage?.[entry.host];
      if (last) {
        const { text, tone } = describePageResult(last);
        row.append(metaLine(`Last page ${formatLastCapture(last)}: ${text}`, tone));
      } else if (isGranted) {
        row.append(metaLine("No pages sent yet — open a series or chapter page."));
      }
    }

    if (!isGranted && entry.capture) {
      row.append(
        metaLine(
          "Granting lets Kiri copy the series and chapter pages you open here. If you're " +
            "logged in, a page can include your account details; it goes only to your Kiri.",
        ),
      );
    }

    if (isGranted && entry.cookie) {
      row.append(metaLine(`Cookies sent: ${formatLastCapture(status.lastCapture?.[entry.host])}`));
    }

    if (isGranted && entry.capture) {
      const last = status.lastPage?.[entry.host];
      if (status.captureStopped?.[entry.host] && last?.reason !== "http-404") {
        row.append(metaLine(PAGE_FAILURES["http-404"], "err"));
      }
      row.append(autoSendToggle(entry, status.captureAuto?.[entry.host] !== false));
    }

    if (!isGranted || entry.cookie) {
      const action = document.createElement("button");
      action.className = "small" + (isGranted ? " secondary" : "");
      action.textContent = isGranted ? "Send cookies" : "Grant";
      action.addEventListener("click", async () => {
        action.disabled = true;
        let error = null;
        try {
          if (isGranted) {
            error = await sendCookies(entry.host);
          } else {
            const grantedNow = await grantEntry(entry);
            if (grantedNow && entry.cookie) {
              error = await sendCookies(entry.host);
            }
          }
        } catch (caught) {
          error = `${entry.host}: ${caught?.message || "unknown error"}.`;
        }
        await render();
        if (error) setStatus(error, "err");
      });
      row.append(action);
    }

    hostsListEl.appendChild(row);
  }
}

currentActionBtn.addEventListener("click", async () => {
  const action = currentAction;
  if (!action || !currentTab) return;
  currentActionBtn.disabled = true;
  let message = null;
  try {
    if (action.type === "page") {
      setStatus("Sending…", "");
      // No grant needed: opening this popup from the toolbar gave the
      // extension activeTab access to this one tab.
      const result = await chrome.runtime.sendMessage({
        type: "kiri-send-page",
        tabId: currentTab.id,
      });
      message = describePageResult(result);
    } else {
      const grantedNow = await grantEntry(action.entry);
      if (grantedNow) {
        setStatus("Sending…", "");
        const error = await sendCookies(action.entry.host);
        message = error ? { text: error, tone: "err" } : { text: "Cookies sent.", tone: "ok" };
      }
    }
  } catch (error) {
    message = { text: `Failed: ${error?.message || "unknown"}.`, tone: "err" };
  }
  await render();
  if (message) setStatus(message.text, message.tone);
});

const refreshBtn = document.getElementById("refresh");
refreshBtn.addEventListener("click", async () => {
  refreshBtn.disabled = true;
  setStatus("Refreshing the site list…", "");
  let result = null;
  try {
    result = await chrome.runtime.sendMessage({ type: "kiri-refresh" });
  } catch (error) {
    result = { ok: false, reason: error?.message || "unknown" };
  }
  await render();
  refreshBtn.disabled = false;
  if (!result?.ok) setStatus(`Couldn't refresh: ${result?.reason || "unknown"}.`, "err");
});

document.getElementById("openOptions").addEventListener("click", () => {
  chrome.runtime.openOptionsPage();
});

chrome.storage.onChanged.addListener((changes, areaName) => {
  if (
    (areaName === "session" && "captureBatch" in changes) ||
    (areaName === "local" && "lastBatch" in changes)
  ) {
    void (async () => {
      currentTab = await getCurrentTab();
      await render();
    })();
  }
});

void (async () => {
  currentTab = await getCurrentTab();
  await render();
})();
