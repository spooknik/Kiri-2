"use client";

import { useEffect } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useRouter } from "next/navigation";
import { authClient } from "@/lib/auth/client";
import { clearClientOfflineState } from "@/lib/offline/client-reset";

/** Calls better-auth's POST /api/auth/sign-out, clears offline caches, then sends you to /login. */
export function LogoutRunner() {
  const router = useRouter();
  const queryClient = useQueryClient();

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        await authClient.signOut();
      } finally {
        await clearClientOfflineState(queryClient);
        if (!cancelled) {
          router.replace("/login");
          router.refresh();
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [router, queryClient]);

  return <p className="text-center text-sm text-secondary">Signing out…</p>;
}
