"use client";

import { useEffect, useRef } from "react";
import Link from "next/link";
import { CircleAlert } from "lucide-react";
import { toast } from "sonner";
import { useOrderAction } from "@/components/orders/use-order-action";
import { Button } from "@/components/ui/button";
import { ackKitchenIssuesAction } from "@/lib/cafe/actions";
import { formatQty } from "@/lib/money";

export interface KitchenIssueView {
  id: string;
  order_id: string;
  /** "Table T6 #12" or "Takeaway #7". */
  title?: string;
  name: string;
  quantity: number;
  reason: string | null;
}

/** A chime-free nudge: a toast the first time this screen sees each new "can't make". */
function useAnnounce(issues: readonly KitchenIssueView[]) {
  const seen = useRef<Set<string> | null>(null);
  useEffect(() => {
    const before = seen.current;
    seen.current = new Set(issues.map((i) => i.id));
    if (!before) return;
    const fresh = issues.filter((i) => !before.has(i.id));
    if (fresh.length === 0) return;
    const first = fresh[0];
    toast.warning(`Kitchen can't make ${formatQty(first.quantity)} × ${first.name}${first.title ? ` (${first.title})` : ""}`, {
      description: first.reason ?? undefined,
      duration: 10_000,
    });
  }, [issues]);
}

/**
 * The kitchen struck dishes it cannot make: the waiter sees them here until
 * someone taps OK (after offering the guest something else). The dish is already
 * off the bill.
 */
export function KitchenIssues({
  issues,
  onSwap,
  showOrderLink = false,
}: {
  issues: KitchenIssueView[];
  /** Order screen: "Pick another dish" (closes the alert and shows the menu). */
  onSwap?: () => void;
  /** Orders board: a link to each order. */
  showOrderLink?: boolean;
}) {
  const act = useOrderAction();
  useAnnounce(issues);
  if (issues.length === 0) return null;
  const ack = (ids: string[], then?: () => void) =>
    act.run(() => ackKitchenIssuesAction({ item_ids: ids }), { onSuccess: () => then?.() });
  return (
    <div role="alert" className="space-y-1.5 rounded-xl border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-900">
      {issues.map((i) => (
        <div key={i.id} className="flex flex-wrap items-center gap-2">
          <CircleAlert className="size-4 shrink-0" aria-hidden />
          <p className="min-w-0 flex-1">
            <strong>
              Kitchen can&apos;t make {formatQty(i.quantity)} × {i.name}
            </strong>
            {i.title ? ` · ${i.title}` : ""}
            {i.reason ? `: ${i.reason}` : ""}. It is off the bill.
          </p>
          {showOrderLink ? (
            <Button asChild size="sm" variant="outline" className="h-9">
              <Link href={`/app/orders/${i.order_id}`}>Open</Link>
            </Button>
          ) : null}
          {onSwap ? (
            <Button size="sm" variant="outline" className="h-9" disabled={act.pending} onClick={() => ack([i.id], onSwap)}>
              Pick another dish
            </Button>
          ) : null}
          <Button size="sm" className="h-9" disabled={act.pending} onClick={() => ack([i.id])}>
            OK
          </Button>
        </div>
      ))}
    </div>
  );
}
