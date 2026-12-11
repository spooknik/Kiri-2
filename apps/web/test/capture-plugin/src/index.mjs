/**
 * A capture-mode plugin for the host's integration tests
 * (src/lib/plugins/captures.int.test.ts), shaped like Mangago: series and
 * chapter pages come only from captures (`ctx.http.fetchText` on a capture
 * host), chapter URLs carry a `/p-N/` tail the descriptor normalises away.
 *
 * Images are embedded in the captured chapter page as base64 and decoded by
 * `downloadPage`, so a sync never touches the network (`fetchHosts` is empty).
 */
import { definePlugin, parseError } from "@kiri/source-sdk";

const BASE = "https://www.capture.test";
const SERIES_PATH = /^\/series\/([^/?]+)\/?$/;

function attr(tag, name) {
  const match = tag.match(new RegExp(`\\b${name}="([^"]*)"`, "i"));
  return match ? match[1] : undefined;
}

export default definePlugin({
  id: "capture-test",
  name: "Capture Test",
  version: "1.0.0",
  hosts: ["www.capture.test", "capture.test"],

  async resolve(url, ctx) {
    let parsed;
    try {
      parsed = new URL(url);
    } catch {
      return null;
    }
    if (parsed.hostname !== "www.capture.test" && parsed.hostname !== "capture.test") return null;
    const match = SERIES_PATH.exec(parsed.pathname);
    if (!match) return null;
    const slug = match[1];
    const normalizedUrl = `${BASE}/series/${slug}/`;
    // On a capture host: served from KIRI_CAPTURE_DIR, NEEDS_CAPTURE when absent.
    const html = await ctx.http.fetchText(normalizedUrl);
    const title = /<h1>([^<]*)<\/h1>/.exec(html)?.[1]?.trim() || slug;
    return { handled: true, normalizedUrl, slug, title, mediaType: "MANGA" };
  },

  async listChapters(series, ctx) {
    const html = await ctx.http.fetchText(series.normalizedUrl);
    const chapters = [];
    for (const match of html.matchAll(/<a\b[^>]*class="ch"[^>]*>([^<]*)<\/a>/gi)) {
      const href = attr(match[0], "href");
      const number = Number(attr(match[0], "data-n"));
      if (!href || !Number.isFinite(number)) continue;
      chapters.push({
        slug: `chapter-${number}`,
        url: new URL(href, BASE).href,
        title: match[1].trim(),
        number,
        chapterOrder: number,
      });
    }
    if (chapters.length === 0) throw parseError("No chapters on the series page");
    return chapters;
  },

  async listPages(chapter, ctx) {
    const html = await ctx.http.fetchText(chapter.url);
    const pages = [];
    for (const match of html.matchAll(/data-img="([A-Za-z0-9+/=]+)"/g)) {
      pages.push({
        index: pages.length + 1,
        url: `${BASE}/img/${chapter.slug}/${pages.length + 1}?d=${encodeURIComponent(match[1])}`,
      });
    }
    if (pages.length === 0) throw parseError(`No pages in ${chapter.url}`);
    return pages;
  },

  downloadPage(page) {
    const data = new URL(page.url).searchParams.get("d");
    return data ? Buffer.from(data, "base64") : null;
  },
});
