"use client";

import { useEffect, useState, type ReactNode } from "react";
import { QueryClient, QueryClientProvider, type Query } from "@tanstack/react-query";
import { persistQueryClient } from "@tanstack/react-query-persist-client";
import { ToastProvider } from "@/components/ui/toast";
import {
  createQueryPersister,
  QUERY_CACHE_MAX_AGE_MS,
  QUERY_GC_TIME_MS,
  shouldPersistQuery,
} from "@/lib/offline/query-persister";

const APP_VERSION = process.env.NEXT_PUBLIC_APP_VERSION ?? "dev";

export function Providers({ children }: { children: ReactNode }) {
  const [queryClient] = useState(
    () =>
      new QueryClient({
        defaultOptions: {
          queries: {
            staleTime: 30 * 1000,
            retry: 1,
            refetchOnWindowFocus: true,
            // Rehydrated data is shown instantly, but it is a *snapshot* from
            // the last session and `staleTime` would otherwise suppress the
            // refetch for its whole window — so a full page load could render
            // half-minute-old data as if it were fresh. Always revalidating on
            // mount restores the pre-persistence guarantee (a navigation shows
            // current data) while keeping the offline win (something renders
            // immediately, and offline the service worker answers the refetch
            // from its own cache).
            refetchOnMount: "always",
            gcTime: QUERY_GC_TIME_MS,
          },
        },
      }),
  );

  // Restore and subscribe to IndexedDB persistence in an effect so SSR and
  // initial client hydration render the exact same `QueryClientProvider` tree
  // (avoiding PersistQueryClientProvider's `isRestoring: true` hydration mismatch).
  useEffect(() => {
    const persister = createQueryPersister();
    if (!persister) return;
    const [unsubscribe] = persistQueryClient({
      queryClient,
      persister,
      maxAge: QUERY_CACHE_MAX_AGE_MS,
      // A deploy that changes a response shape must not rehydrate the old one.
      buster: APP_VERSION,
      dehydrateOptions: {
        shouldDehydrateQuery: (query: Query) => shouldPersistQuery(query),
      },
    });
    return unsubscribe;
  }, [queryClient]);

  return (
    <QueryClientProvider client={queryClient}>
      <ToastProvider>{children}</ToastProvider>
    </QueryClientProvider>
  );
}
