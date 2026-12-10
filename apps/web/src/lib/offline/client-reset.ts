"use client";

/**
 * Wipe every client-side offline and auth-scoped cache on sign-out or when a
 * different account signs in on the same browser.
 *
 * Without this, signing out leaves private series covers/pages in CacheStorage,
 * persisted TanStack Query snapshots in IndexedDB, and queued offline writes in
 * `kiri-offline/ops` — which would then be readable at `/offline` or flushed
 * under the next user's session cookie.
 */
import type { QueryClient } from "@tanstack/react-query";
import { notifyCatalogChanged } from "@/lib/offline/catalog";
import { OFFLINE_CACHES } from "@/lib/offline/cache-names";
import { idbClearAll } from "@/lib/offline/db";
import { clearPersistedQueryCache } from "@/lib/offline/query-persister";
import { resetSyncQueueForLogout } from "@/lib/offline/sync-queue";
import { READER_PREFS_STORAGE_KEY } from "@/lib/reader/prefs";
import { resetReaderPrefsCache } from "@/lib/reader/prefs-store";

export const OFFLINE_OWNER_STORAGE_KEY = "kiri.offline.owner";

/** Legacy Serwist `defaultCache` buckets that older builds may have populated. */
const LEGACY_RUNTIME_CACHES = ["apis", "pages-rsc", "pages-rsc-prefetch", "others"] as const;

async function clearRuntimeCaches(): Promise<void> {
  if (typeof caches === "undefined") return;
  const targets = [...OFFLINE_CACHES, ...LEGACY_RUNTIME_CACHES];
  await Promise.allSettled(targets.map((name) => caches.delete(name)));
}

function clearLocalStorageKeys(): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.removeItem(READER_PREFS_STORAGE_KEY);
    window.localStorage.removeItem(OFFLINE_OWNER_STORAGE_KEY);
  } catch {
    // Private browsing or storage disabled.
  }
  resetReaderPrefsCache();
}

/** Purge in-memory queries, IndexedDB stores, CacheStorage, and reader prefs. */
export async function clearClientOfflineState(queryClient?: QueryClient): Promise<void> {
  queryClient?.clear();
  resetSyncQueueForLogout();
  clearLocalStorageKeys();
  await Promise.allSettled([clearPersistedQueryCache(), idbClearAll(), clearRuntimeCaches()]);
  notifyCatalogChanged();
}

/**
 * Track which user owns the browser's offline caches. If a different user signs
 * in (for example after an expired session or another tab signing out), purge
 * the previous user's caches and sync queue before any flush or render runs.
 */
export async function ensureOfflineOwner(
  userId: string,
  queryClient?: QueryClient,
): Promise<boolean> {
  if (typeof window === "undefined") return false;
  let previousOwner: string | null = null;
  try {
    previousOwner = window.localStorage.getItem(OFFLINE_OWNER_STORAGE_KEY);
  } catch {
    return false;
  }

  let cleared = false;
  if (previousOwner && previousOwner !== userId) {
    await clearClientOfflineState(queryClient);
    cleared = true;
  }

  try {
    window.localStorage.setItem(OFFLINE_OWNER_STORAGE_KEY, userId);
  } catch {
    // Ignore storage quota / private mode failures.
  }
  return cleared;
}
