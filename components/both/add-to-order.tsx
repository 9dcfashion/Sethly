"use client";

import { useState, useTransition } from "react";
import { Loader2, RefreshCw, UtensilsCrossed } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import type { ActionResult } from "@/lib/actions";
import { loadJoinableOrdersAction, moveCartToOrderAction } from "@/lib/both/actions";
import type { JoinableOrder } from "@/lib/both/schema";
import { posCartToShelf } from "@/lib/both/shelf";
import { formatINR } from "@/lib/money";
import { formatElapsed, minutesSince } from "@/lib/orders/time";
import type { CartState } from "@/lib/pos/types";
import { useAppRouter } from "@/lib/use-app-router";
import { cn } from "@/lib/utils";

const NETWORK = "Could not reach the server. Check your connection and try again.";

async function call<T>(action: () => Promise<ActionResult<T>>): Promise<ActionResult<T>> {
  try {
    return await action();
  } catch {
    return { ok: false, error: NETWORK };
  }
}

/**
 * "Add to a table" on the POS of a shop-and-café counter: the guest who ate at a
 * table (or has a counter token) also buys packed goods. The goods on this bill
 * move onto that order, handed over and never sent to the kitchen, and the
 * settle screen opens with everything on one bill for one payment.
 *
 * Tap the button, tap the table: two taps. The POS bill is cleared once moved.
 */
export function AddToOrder({
  cart,
  outletId,
  canSettle,
  onMoved,
  className,
}: {
  cart: CartState;
  outletId: string;
  /** The cashier may take payment: open the settle screen (else the order). */
  canSettle: boolean;
  /** The goods are on the order: start a fresh POS bill. */
  onMoved: () => void;
  className?: string;
}) {
  const router = useAppRouter();
  const [open, setOpen] = useState(false);
  const [orders, setOrders] = useState<JoinableOrder[] | null>(null);
  const [loadedAt, setLoadedAt] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [loading, startLoading] = useTransition();
  const [moving, startMoving] = useTransition();
  const [target, setTarget] = useState<string | null>(null);

  function load() {
    setError(null);
    startLoading(async () => {
      const result = await call(() => loadJoinableOrdersAction({ outlet_id: outletId }));
      if (result.ok) {
        setOrders(result.data);
        setLoadedAt(Date.now());
      } else setError(result.error);
    });
  }

  function start() {
    const check = posCartToShelf(cart);
    if (!check.ok) return void toast.error(check.error);
    setOrders(null);
    setOpen(true);
    load();
  }

  function move(order: JoinableOrder) {
    const check = posCartToShelf(cart);
    if (!check.ok) return void toast.error(check.error);
    setTarget(order.id);
    startMoving(async () => {
      // The bill's own id makes the move safe to retry: the same lines are never added twice.
      const result = await call(() => moveCartToOrderAction({ order_id: order.id, client_uuid: cart.clientUuid, lines: check.lines }));
      setTarget(null);
      if (!result.ok) return void toast.error(result.error);
      onMoved();
      setOpen(false);
      toast.success(`Added to ${order.title}`, {
        description: canSettle ? "Take one payment for everything." : "Ask the cashier to take the payment.",
      });
      router.push(canSettle ? `/app/orders/${order.id}/settle` : `/app/orders/${order.id}`);
    });
  }

  return (
    <>
      <Button type="button" variant="outline" className={className} onClick={start} disabled={cart.lines.length === 0}>
        <UtensilsCrossed aria-hidden /> Add to a table
      </Button>
      <Dialog open={open} onOpenChange={(next) => !moving && setOpen(next)}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>Add to which order?</DialogTitle>
            <DialogDescription>
              These items go on the guest&apos;s table or token bill (not to the kitchen), so they pay once for everything.
            </DialogDescription>
          </DialogHeader>
          {error ? (
            <div className="grid gap-2 rounded-xl border border-red-200 bg-red-50 p-3 text-sm text-red-900">
              <p>{error}</p>
              <Button type="button" variant="outline" size="sm" className="justify-self-start" onClick={load}>
                <RefreshCw aria-hidden /> Try again
              </Button>
            </div>
          ) : orders === null || loading ? (
            <p className="flex items-center gap-2 py-6 text-sm text-muted-foreground" role="status">
              <Loader2 className="size-4 animate-spin" aria-hidden /> Loading running orders…
            </p>
          ) : orders.length === 0 ? (
            <p className="py-6 text-sm text-muted-foreground">No table or counter order is running right now. Bill these items here instead.</p>
          ) : (
            <ul className="-mx-1 grid max-h-[60dvh] gap-2 overflow-y-auto px-1">
              {orders.map((o) => {
                const minutes = minutesSince(o.created_at, loadedAt);
                return (
                  <li key={o.id}>
                    <button
                      type="button"
                      disabled={moving}
                      onClick={() => move(o)}
                      className={cn(
                        "flex min-h-14 w-full items-center gap-3 rounded-xl border bg-background px-3 py-2 text-left outline-none hover:bg-muted focus-visible:ring-3 focus-visible:ring-ring/50 disabled:opacity-60",
                        target === o.id && "border-navy",
                      )}
                    >
                      <span className="min-w-0 flex-1">
                        <span className="block truncate font-semibold">
                          {o.title} <span className="tabular text-sm font-normal text-muted-foreground">#{o.order_no}</span>
                        </span>
                        <span className="block truncate text-xs text-muted-foreground">
                          {o.item_count} {o.item_count === 1 ? "item" : "items"}
                          {minutes !== null ? ` · ${formatElapsed(minutes)}` : ""}
                          {o.customer_name ? ` · ${o.customer_name}` : ""}
                          {o.status === "billed" ? " · check printed" : ""}
                        </span>
                      </span>
                      <span className="tabular shrink-0 text-sm font-semibold">{formatINR(o.total_paise)}</span>
                      {target === o.id ? <Loader2 className="size-4 shrink-0 animate-spin" aria-hidden /> : null}
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </DialogContent>
      </Dialog>
    </>
  );
}
