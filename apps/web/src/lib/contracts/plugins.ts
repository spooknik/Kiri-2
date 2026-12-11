/**
 * Content-source plugin contract: the descriptor an installed plugin ships,
 * the admin API for managing plugins, per-series source configuration and
 * the Browser Bridge extension endpoints (cookies and captured pages).
 */
import { z } from "zod";
import {
  validateCaptureConfig,
  type CaptureConfig,
  type CaptureNormalizeOptions,
  type CapturePageKind,
  type CapturePageRule,
} from "@/lib/plugins/capture-url";
import { httpUrl, MEDIA_TYPES, type MediaType } from "./series";

export const PLUGIN_CAPABILITIES = [
  "network",
  "cookie",
  "browser",
  "subprocess",
  "capture",
] as const;
export type PluginCapability = (typeof PLUGIN_CAPABILITIES)[number];

export const PLUGIN_STATUSES = ["ENABLED", "DISABLED", "BROKEN"] as const;
export type PluginStatus = (typeof PLUGIN_STATUSES)[number];

/** `kiri-plugin.json` — validated at install and at boot. */
export const pluginDescriptorSchema = z
  .object({
    id: z
      .string()
      .regex(
        /^(?:[a-z0-9](?:[a-z0-9-]{1,38}[a-z0-9])|[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?){2,})$/,
        "id must be a slug (2-40 chars) or reverse-DNS name",
      ),
    name: z.string().trim().min(1).max(80),
    version: z.string().regex(/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/, "version must be semver"),
    sdk: z.string().trim().min(1).max(60),
    entry: z
      .string()
      .trim()
      .min(1)
      .max(200)
      .refine((v) => !v.includes("..") && !v.startsWith("/") && !/^[a-zA-Z]:/.test(v), {
        message: "entry must be a relative path inside the plugin directory",
      }),
    hosts: z
      .array(
        z
          .string()
          .trim()
          .toLowerCase()
          .regex(
            /^(?:\*\.)?(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/,
            "hosts are host names, optionally with a leading *. wildcard label",
          ),
      )
      .min(1)
      .max(50),
    capabilities: z.array(z.enum(PLUGIN_CAPABILITIES)).default(["network"]),
    mediaTypes: z.array(z.enum(MEDIA_TYPES)).default([]),
    adult: z.boolean().default(false),
    homepage: httpUrl().optional(),
    license: z.string().trim().max(60).optional(),
    minKiriVersion: z.string().trim().max(30).optional(),
    settings: z
      .array(
        z
          .object({
            key: z.string().regex(/^[a-zA-Z][a-zA-Z0-9_]{0,40}$/),
            type: z.enum(["string", "number", "boolean", "select"]),
            label: z.string().trim().min(1).max(80),
            default: z.union([z.string(), z.number(), z.boolean()]).optional(),
            description: z.string().trim().max(300).optional(),
            options: z
              .array(
                z.union([
                  z.string().trim().min(1).max(120),
                  z.object({
                    value: z.string().trim().min(1).max(120),
                    label: z.string().trim().min(1).max(120),
                  }),
                ]),
              )
              .min(1)
              .max(100)
              .optional(),
          })
          .refine(
            (entry) => entry.type !== "select" || (entry.options && entry.options.length > 0),
            {
              message: 'settings with type "select" must declare a non-empty options array',
              path: ["options"],
            },
          ),
      )
      .max(30)
      .default([]),
    /** A plugin may ask for the sandbox to be relaxed; admins must accept it explicitly. */
    sandbox: z.enum(["strict", "relaxed"]).default("strict"),
    /**
     * Capture mode (docs/PLUGINS.md §12). Validated against `hosts` below with
     * the same rules as the SDK's `validateCaptureConfig`; the parsed value is the
     * normalised block (hosts lowercased, `fetchHosts` defaulted to `[]`).
     */
    capture: z.unknown().optional(),
  })
  .transform((descriptor, ctx) => {
    // Without a block the key stays absent, so `descriptorHash` of every
    // pre-capture plugin is unchanged.
    const { capture: rawCapture, ...rest } = descriptor;
    const typed: typeof rest & { capture?: CaptureConfig } = rest;
    if (rawCapture === undefined) return typed;
    const result = validateCaptureConfig(rawCapture, rest.hosts);
    if (!result.ok) {
      for (const message of result.errors) {
        ctx.addIssue({ code: "custom", path: ["capture"], message });
      }
      return z.NEVER;
    }
    return { ...typed, capture: result.config };
  });
export type PluginDescriptor = z.infer<typeof pluginDescriptorSchema>;

export interface PluginView {
  id: string;
  name: string;
  version: string;
  sdkRange: string;
  hosts: string[];
  capabilities: PluginCapability[];
  mediaTypes: MediaType[];
  adult: boolean;
  homepage: string | null;
  license: string | null;
  status: PluginStatus;
  lastError: string | null;
  installSource: string | null;
  installedAt: string;
  updatedAt: string;
  /** Series currently bound to this plugin. */
  sourceCount: number;
  /** Whether a plugin-level credential (from the extension) is stored. */
  hasCredential: boolean;
  /**
   * Capture mode: pages on this plugin's sites come from the user's browser
   * (the "needs your browser" badge). True when the descriptor has a valid
   * `capture` block.
   */
  capture: boolean;
}

/** POST /api/plugins (admin) — starts a PLUGIN_INSTALL job. */
export const installPluginSchema = z
  .discriminatedUnion("type", [
    z.object({ type: z.literal("upload"), uploadId: z.uuid() }),
    z.object({ type: z.literal("url"), url: httpUrl() }),
    z.object({
      type: z.literal("git"),
      // http(s) only: `ext::` and `file://` remotes make a clone an exec.
      url: httpUrl(),
      ref: z.string().max(100).optional(),
    }),
  ])
  .and(
    z.object({
      /** Required when the descriptor declares `sandbox: "relaxed"`. */
      acceptRelaxedSandbox: z.boolean().default(false),
    }),
  );
export type InstallPluginInput = z.infer<typeof installPluginSchema>;

/** PATCH /api/plugins/:id (admin) */
export const updatePluginSchema = z.object({
  status: z.enum(["ENABLED", "DISABLED"]).optional(),
});

// ---------------------------------------------------------------------------
// Per-series source
// ---------------------------------------------------------------------------

export const SOURCE_STATUSES = [
  "UNCONFIGURED",
  "NEEDS_PLUGIN",
  "PENDING",
  "RUNNING",
  "READY",
  "FAILED",
] as const;
export type SourceStatus = (typeof SOURCE_STATUSES)[number];

export const AUTO_SYNC_MODES = ["INHERIT", "DISABLED", "CUSTOM"] as const;
export type AutoSyncMode = (typeof AUTO_SYNC_MODES)[number];

/**
 * Capture-mode state of a source (null on `SourceView` for other plugins).
 * Everything the series page needs for "last captured" and "N chapters
 * waiting for capture".
 */
export interface SourceCaptureView {
  /** The series page to open in the browser (its capture key). */
  seriesUrl: string | null;
  /** When the stored series page was captured; null = never. */
  seriesCapturedAt: string | null;
  /** Chapters still waiting for their page to be opened (no capture stored). */
  awaitingCount: number;
  /** The first {@link SOURCE_CAPTURE_AWAITING_LIMIT} of them, in reading order. */
  awaiting: { chapterId: string; title: string; number: number | null; url: string }[];
  /** Chapters whose page has arrived but which the next sync has yet to download. */
  capturedPendingCount: number;
  /** True while a debounced capture-triggered sync timer is waiting to queue a job. */
  syncScheduled: boolean;
}

/** Cap on `SourceCaptureView.awaiting`; `awaitingCount` is the real total. */
export const SOURCE_CAPTURE_AWAITING_LIMIT = 100;

export interface SourceView {
  seriesId: string;
  plugin: {
    id: string;
    name: string;
    status: PluginStatus;
    needsCookie: boolean;
    /** A capture-mode plugin ("needs your browser"). */
    capture: boolean;
  } | null;
  /** Set when the source came from Kiri 1.x and its plugin is not installed. */
  v1Site: string | null;
  normalizedUrl: string | null;
  status: SourceStatus;
  lastError: string | null;
  lastErrorCode: string | null;
  lastSyncedAt: string | null;
  hasSeriesCookie: boolean;
  cookieUpdatedAt: string | null;
  hasPluginCredential: boolean;
  autoSyncMode: AutoSyncMode;
  autoSyncIntervalMinutes: number | null;
  /** Effective interval after INHERIT resolution, null when disabled. */
  effectiveIntervalMinutes: number | null;
  activeJobId: string | null;
  settings: Record<string, string | number | boolean>;
  /**
   * Capture mode only (null otherwise). `status: "PENDING"` with
   * `lastErrorCode: "NEEDS_CAPTURE"` means the series page itself has not been
   * captured yet — a call to action, not an error.
   */
  capture: SourceCaptureView | null;
}

/** POST /api/plugins/resolve — which plugin handles a URL (used by the series form). */
export const resolveUrlSchema = z.object({ url: httpUrl() });
export interface ResolveUrlResponse {
  handled: boolean;
  pluginId: string | null;
  pluginName: string | null;
  normalizedUrl: string | null;
  slug: string | null;
  title: string | null;
  mediaType: MediaType | null;
  coverUrl: string | null;
  needsCookie: boolean;
  /**
   * Capture mode: the plugin handles this site but needs the page from the
   * user's browser first (`handled` is false, `pluginId`/`pluginName` are set).
   * Never cached; a capture of the page clears it.
   */
  needsCapture: boolean;
  /** With `needsCapture`: the page to open (normalised), and what it is. */
  captureUrl: string | null;
  captureKind: CapturePageKind | null;
  /** Set when a visible series already uses this normalized URL. */
  existingSeriesId: string | null;
}

/** PUT /api/series/:id/source — bind a URL (resolve + create/replace the source). */
export const configureSourceSchema = z.object({
  url: httpUrl(),
  settings: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).optional(),
});

/** PATCH /api/series/:id/source */
export const updateSourceSchema = z.object({
  autoSyncMode: z.enum(AUTO_SYNC_MODES).optional(),
  autoSyncIntervalMinutes: z.number().int().min(60).max(43_200).nullish(),
  settings: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).optional(),
});

/** PUT /api/series/:id/source/credential — paste a cookie for this series. */
export const sourceCredentialSchema = z.object({
  cookie: z.string().trim().min(1).max(20_000),
  userAgent: z.string().trim().max(500).nullish(),
});

/** POST /api/series/:id/source/sync */
export const syncSourceSchema = z.object({
  kind: z.enum(["sync", "verify"]).default("sync"),
});

// ---------------------------------------------------------------------------
// Browser Bridge extension (formerly Cookie Bridge)
// ---------------------------------------------------------------------------

/** One entry of GET /api/plugins/hosts. */
export interface ExtensionHostEntry {
  host: string;
  pluginId: string;
  pluginName: string;
  /** Forward this site's cookies (the plugin declares `cookie`). */
  cookie: boolean;
  /** Send pages matching these rules (capture mode), else null. */
  capture: { pages: CapturePageRule[]; normalize: CaptureNormalizeOptions } | null;
}

/** GET /api/plugins/hosts (extension token) */
export interface ExtensionHostsResponse {
  hosts: ExtensionHostEntry[];
}

/** Largest captured page accepted, as characters and as UTF-8 bytes. */
export const MAX_CAPTURE_HTML_LENGTH = 5_000_000;
/** Longest page URL accepted. */
export const MAX_CAPTURE_URL_LENGTH = 2048;

/** POST /api/plugins/captures (extension token) */
export const extensionCaptureSchema = z.object({
  url: z.string().trim().min(1).max(MAX_CAPTURE_URL_LENGTH),
  html: z.string().min(1).max(MAX_CAPTURE_HTML_LENGTH),
  capturedAt: z.string().max(64).optional(),
  userAgent: z.string().max(1000).nullish(),
});

/** 200 from POST /api/plugins/captures. */
export interface ExtensionCaptureResponse {
  /** What the page was matched to; null = kept, but no series uses it yet. */
  matched: "series" | "chapter" | null;
  seriesTitle?: string;
  /** A sync was scheduled (debounced) for the matched series. */
  queued: boolean;
}

/** 200 from GET /api/plugins/captures/pending?url=… (extension token). */
export interface ExtensionPendingCapturesResponse {
  matched: boolean;
  seriesId: string | null;
  seriesTitle: string | null;
  seriesUrl: string | null;
  awaitingCount: number;
  capturedPendingCount: number;
  /** First {@link SOURCE_CAPTURE_AWAITING_LIMIT} uncaptured chapters in reading order. */
  chapters: { chapterId: string; title: string; number: number | null; url: string }[];
}

/** POST /api/plugins/credentials (extension token) */
export const extensionCredentialSchema = z.object({
  host: z.string().trim().min(1).max(253),
  cookie: z.string().trim().min(1).max(20_000),
  userAgent: z.string().trim().max(500).nullish(),
});

/** GET /api/admin/plugins/extension-token (admin) — derived from APP_SECRET, shown to admins. */
export interface ExtensionTokenResponse {
  token: string;
  ingestUrl: string;
  hostsUrl: string;
}
