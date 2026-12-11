# Kiri Browser Bridge (Chrome/Chromium extension)

Formerly **Kiri Cookie Bridge**. It does two jobs for sites a Kiri content-source plugin can't
reach on its own, both limited to sites your Kiri instance names and you grant:

- **Cookies** — instead of opening DevTools, copying `cf_clearance` by hand, and pasting it into
  Kiri every time it expires, grant the extension access to a site once and it captures that
  site's cookies (including the HttpOnly `cf_clearance` that page scripts can't read) plus the
  matching User-Agent, and sends them to your Kiri instance. Any sync for that site then uses the
  freshest credentials automatically.
- **Pages (capture mode)** — some sites turn away every automated client but let people's
  browsers straight through, so there is no cookie that helps. For those, you browse the site
  normally and the extension sends Kiri a copy of the **series and chapter pages you open**. The
  plugin reads those copies instead of fetching the pages itself. See
  [`docs/CAPTURE-MODE.md`](../docs/CAPTURE-MODE.md).

Unlike Kiri v1's extension, this one carries **no built-in list of sites**. On install, on
browser startup, and once a day, it asks your Kiri instance which hosts its _installed plugins_
actually need (`GET /api/plugins/hosts`) and adapts as you install/uninstall plugins — nothing
to keep in sync by hand.

Desktop Chrome (and Chromium-based browsers such as Edge) only. Reading on a phone sends nothing.

## How it works

```
Options page: set your Kiri instance URL + extension token, Test connection
  → background fetches GET /api/plugins/hosts  (the sites your installed plugins need,
    and for each whether it wants cookies, pages, or both)
Popup: "Grant" a site  (a real user click — Chrome requires this for host permissions)

Cookie sites — you browse the site normally (or click "Send cookies")
  → background reads chrome.cookies.getAll({ domain }) (incl. HttpOnly cf_clearance)
  → drops volatile Cloudflare cookies (__cf_bm, _cfuvid, cf_chl_*) — replaying those from
    Kiri's server IP just triggers a fresh challenge
  → POST { host, cookie, userAgent } → <Kiri>/api/plugins/credentials  (Bearer token)
  → Kiri stores it per host; a series without its own cookie falls back to it

Page sites — you open a series or chapter page (or click "Send this page")
  → the page finishes loading in the tab's main frame, on exactly the granted host, over https,
    and its path matches one of the plugin's series/chapter patterns
  → background reads the page's URL and DOM (document.documentElement.outerHTML) in one go
  → skips Cloudflare "Just a moment…" check pages, pages over 5 MB, and pages it sent in the
    last minute or already sent unchanged
  → POST { url, html, capturedAt, userAgent } → <Kiri>/api/plugins/captures  (Bearer token)
  → Kiri matches it to a series and queues a sync; the popup shows what happened,
    e.g. "Mousetrap — series page, sync queued" or "Not matched to a series in Kiri"
```

Credentials are stored **per host**, so one grant covers every series synced from that site. A
per-series cookie pasted in the Kiri UI still takes precedence over the extension's.

For page sites, opening a series page is how Kiri finds new chapters, and clicking through a
chapter (you don't have to read it) is how Kiri gets its page list. Kiri can't check those sites
on a timer — it only learns what you open.

## Assisted chapter capture (optional, user-started)

By default the extension is completely passive — it only copies pages **you** loaded, and ignores
pages Chrome prerenders in the background. When you are on a granted capture site for a series
tracked in Kiri that has chapters waiting to be captured, the popup also offers two explicit
user-triggered helpers for **that tab**:

- **Open next** — navigates the current tab to the next uncaptured chapter (1 click = 1 chapter).
- **Auto-capture** — steps the current tab through a chosen batch of waiting chapters (5, 10, 25,
  50, or up to 100) with a 3.5–6.5 s pause between chapters. It stops immediately if you click
  **Stop**, close or navigate the tab away, or hit a Cloudflare check.

## Install (load unpacked)

1. Open `chrome://extensions` (or `edge://extensions`).
2. Enable **Developer mode**.
3. Click **Load unpacked** and select this `extension/` folder.
4. Click the extension's icon → **Options** (or **Details → Extension options**) and set:
   - **Kiri instance URL** — e.g. `https://kiri.example.com` (the address you open Kiri at). It
     must be `https://`; plain `http://` is allowed only for `localhost`.
   - **Extension token** — from your Kiri instance's **Admin → Plugins** page.
     When you save, Chrome asks permission to contact that host — accept it.
5. Click **Test connection** to confirm it can reach Kiri and see how many hosts your installed
   plugins have registered.
6. Open the toolbar popup and click **Grant** next to each site you want covered. Granting is
   per-site by design — Chrome will only let the extension request access one host at a time,
   from a real click.

That's it. Browse a granted site and the bridge does the rest. The popup also has:

- **Send cookies** per cookie site, and for the current tab when it's on one.
- **Send pages automatically** per page site (on by default once granted). Turn it off to send
  only when you ask.
- **Send this page** for the current tab when it's a series or chapter page of a page site. It
  works even before you grant the site: clicking the toolbar icon gives the extension one-time
  access to that tab (Chrome's `activeTab`).
- The last page result per site — what Kiri matched it to, or why it was refused (token
  rejected, page too large, not a series/chapter page, rate limited, Kiri's storage full). If Kiri
  answers that no plugin handles the site any more, automatic sends for it pause until the site
  list next refreshes.

Updating from 2.0 (Cookie Bridge): Chrome may disable the extension until you accept the new
permissions on `chrome://extensions`. Existing grants keep working.

## Permissions

| Permission                           | Why                                                                                                                                                                                                          |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `cookies`                            | Read cookies (incl. HttpOnly `cf_clearance`) for granted cookie sites.                                                                                                                                       |
| `storage`, `alarms`                  | Settings, the cached site list, last results; the daily site-list refresh.                                                                                                                                   |
| `activeTab`                          | The current tab's address for the popup, and **Send this page** on the tab you clicked the icon on.                                                                                                          |
| `webNavigation`                      | Know when a page finished loading, so a series/chapter page on a granted page site can be sent. Chrome words this as "read your browsing history"; the extension ignores every page that isn't one of those. |
| `scripting`                          | Read the loaded page's HTML on a granted page site. Nothing is injected anywhere else, and nothing on the page is changed.                                                                                   |
| `optional_host_permissions: *://*/*` | Lets the extension _ask_ for a site Kiri names. It never gets access without you clicking **Grant**: cookie sites get `*://<host>/*` + subdomains, page-only sites just `https://<host>/*`.                  |

## Why hosts aren't built in

Kiri v1's extension shipped a static list of ~11 sites that had to be kept in sync by hand across
`manifest.json`, `sites.js`, and the server's site registry. In Kiri 2.0, every site is a plugin,
so the set of hosts that matter is whatever's currently installed — the extension just asks.

## Security / privacy

- Cookies and pages are only read for hosts your own Kiri instance's installed plugins listed, and
  only after you've explicitly granted that host (or, for **Send this page**, clicked the toolbar
  icon on that tab) — nothing is read implicitly.
- Pages: only the series and chapter URL patterns the plugin declares, only the main frame, only
  https, only the exact granted host. Nothing else you browse is read or sent.
- **A page can include your account details.** If you're logged in to the site, the HTML of a
  series or chapter page may contain your username or other account info. It goes **only to your
  own Kiri instance**, where it is stored encrypted, deleted per Kiri's retention rules (a
  chapter's page once that chapter is downloaded; anything else after a while), and **never
  rendered** — Kiri only hands it to the plugin's parser.
- Everything is sent only to the Kiri instance URL you configured, authenticated with the token
  from that instance's Admin → Plugins page. The token rotates if `APP_SECRET` changes on the
  server, so a stale token just stops working — nothing gets sent anywhere else.
- The popup keeps only the time and result of the last page per site, not the page or its URL.
- Revoke a grant any time from `chrome://extensions` → Kiri Browser Bridge → **Site access**, or
  by removing the host permission there.

## Caveat

`cf_clearance` is bound to the IP **and** User-Agent that solved the challenge. Kiri syncs from
the server's IP, not your browser's, so a strict Cloudflare configuration may still reject the
cookie. This is the same limitation as pasting the cookie manually in the Kiri UI — the extension
just removes the manual step and keeps the credential fresh. Sites that reject even that are what
capture mode is for.
