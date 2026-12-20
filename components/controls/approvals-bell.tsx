"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { BellRing, ShieldCheck } from "lucide-react";
import { toast } from "sonner";
import { approvalsHeartbeatAction } from "@/lib/controls/actions";
import { deviceInfo } from "@/lib/controls/device";
import { useAppRouter as useRouter } from "@/lib/use-app-router";
import { cn } from "@/lib/utils";

const BEAT_MS = 25_000;

/**
 * For people who approve: a shield in the top bar with the number of requests waiting
 * (cashiers asking "on their phone") and alerts (two refused attempts, a borrowed PIN).
 * Its ping also tells the database which device this person has the app open on, so a PIN
 * typed on a till while they are here is flagged. Polls only while the tab is visible.
 */
export function ApprovalsBell({ outletId }: { outletId: string | null }) {
  const router = useRouter();
  const [counts, setCounts] = useState<{ pending: number; alerts: number }>({ pending: 0, alerts: 0 });
  const lastPending = useRef(0);
  const routerRef = useRef(router);
  useEffect(() => {
    routerRef.current = router;
  }, [router]);

  useEffect(() => {
    let live = true;
    const beat = async () => {
      if (!live || document.visibilityState === "hidden") return;
      const r = await approvalsHeartbeatAction({ ...deviceInfo(), outlet_id: outletId }).catch(() => null);
      if (!live || !r || !r.ok) return;
      if (r.data.pending > lastPending.current) {
        toast("Someone is asking for your approval", {
          id: "approval-request",
          action: { label: "Open", onClick: () => routerRef.current.push("/app/approvals") },
        });
      }
      lastPending.current = r.data.pending;
      setCounts(r.data);
    };
    void beat();
    const timer = window.setInterval(() => void beat(), BEAT_MS);
    const onVisible = () => void beat();
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      live = false;
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [outletId]);

  const total = counts.pending + counts.alerts;
  const label =
    total === 0
      ? "Approvals: nothing waiting"
      : `Approvals: ${counts.pending} waiting${counts.alerts ? `, ${counts.alerts} alert${counts.alerts === 1 ? "" : "s"}` : ""}`;
  return (
    <Link
      href="/app/approvals"
      aria-label={label}
      title={label}
      className="relative flex size-10 items-center justify-center rounded-full text-muted-foreground outline-none hover:bg-muted focus-visible:ring-3 focus-visible:ring-ring/50"
    >
      {counts.pending > 0 ? <BellRing className="size-5 text-saffron" aria-hidden /> : <ShieldCheck className="size-5" aria-hidden />}
      {total > 0 ? (
        <span
          className={cn(
            "tabular absolute -top-0.5 -right-0.5 flex min-w-5 items-center justify-center rounded-full px-1 text-[11px] font-bold text-white",
            counts.pending > 0 ? "bg-red-600" : "bg-amber-600",
          )}
        >
          {total > 9 ? "9+" : total}
        </span>
      ) : null}
    </Link>
  );
}
