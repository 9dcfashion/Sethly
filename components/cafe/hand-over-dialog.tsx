"use client";

import { useEffect, useState } from "react";
import { Loader2, UserRoundCheck } from "lucide-react";
import { callAction, useOrderAction } from "@/components/orders/use-order-action";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { handOverTablesAction, loadWaitersAction } from "@/lib/cafe/actions";

/**
 * Hand tables to another waiter (shift change): one tap on a name. Either one
 * order (`orderIds`) or every running table `fromUser` looks after. Dishes
 * already on them stay the old waiter's (tips are split by who served what).
 */
export function HandOverDialog({
  open,
  onOpenChange,
  outletId,
  orderIds,
  fromUser,
  currentWaiter,
  title,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  outletId: string;
  /** These orders, or null for every table of `fromUser`. */
  orderIds: string[] | null;
  fromUser: string | null;
  /** Left out of the list (already looking after it). */
  currentWaiter: string | null;
  title: string;
}) {
  const act = useOrderAction();
  const [waiters, setWaiters] = useState<Array<{ id: string; name: string }> | null>(null);

  useEffect(() => {
    if (!open) return;
    let live = true;
    void (async () => {
      const result = await callAction(() => loadWaitersAction({ outlet_id: outletId }));
      if (!live) return;
      if (result.ok) setWaiters(result.data);
      else {
        act.report(result.error);
        onOpenChange(false);
      }
    })();
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- load once per opening
  }, [open, outletId]);

  const list = (waiters ?? []).filter((w) => w.id !== currentWaiter);
  return (
    <Dialog open={open} onOpenChange={(next) => !act.pending && onOpenChange(next)}>
      <DialogContent className="sm:max-w-sm">
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>Dishes already served stay theirs for tips; new dishes are the new waiter&apos;s. The owner sees who handed over.</DialogDescription>
        </DialogHeader>
        {waiters === null ? (
          <p className="flex items-center gap-2 py-4 text-sm text-muted-foreground">
            <Loader2 className="size-4 animate-spin" aria-hidden /> Loading the team…
          </p>
        ) : list.length === 0 ? (
          <p className="py-4 text-sm text-muted-foreground">Nobody else takes orders at this outlet.</p>
        ) : (
          <ul className="grid gap-2">
            {list.map((w) => (
              <li key={w.id}>
                <button
                  type="button"
                  disabled={act.pending}
                  onClick={() =>
                    act.run(() => handOverTablesAction({ outlet_id: outletId, order_ids: orderIds, from_user: orderIds ? null : fromUser, to_user: w.id }), {
                      success: (d) => (d.moved === 0 ? "Nothing to hand over" : `${d.moved} ${d.moved === 1 ? "table" : "tables"} handed to ${w.name}`),
                      onSuccess: () => onOpenChange(false),
                    })
                  }
                  className="flex min-h-12 w-full items-center gap-3 rounded-xl border bg-background px-3 text-left font-medium outline-none hover:bg-muted focus-visible:ring-3 focus-visible:ring-ring/50 disabled:opacity-50"
                >
                  <UserRoundCheck className="size-5 text-muted-foreground" aria-hidden />
                  {w.name}
                </button>
              </li>
            ))}
          </ul>
        )}
      </DialogContent>
    </Dialog>
  );
}
