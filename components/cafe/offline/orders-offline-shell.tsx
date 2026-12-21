"use client";

import { useEffect, useState, useSyncExternalStore } from "react";
import Link from "next/link";
import { ArrowLeft, RotateCw, WifiOff } from "lucide-react";
import { useOnline } from "@/components/orders/use-live";
import { Button } from "@/components/ui/button";
import { findOfflineOrder, kotWhere, orderIdFromPath } from "@/lib/cafe/offline/queue";
import { getCafeOfflineStore } from "@/lib/cafe/offline/store";
import type { OfflineOrderRef } from "@/lib/cafe/offline/types";
import { CafeOfflineBar } from "./cafe-offline-bar";

const noSubscribe = () => () => undefined;

/**
 * The Orders screen as the tablet keeps it for an outage (served by the service
 * worker when the server does not answer; app/sw.ts), for the board and for an
 * order screen (/app/orders/<id>: the same copy, the order read from what this
 * tablet saved). It holds no orders from the server: the strip takes new orders,
 * or more dishes for a running order, from the menu, tables and orders saved on
 * this tablet, prints the KOT here and sends it when the internet is back.
 */
export function OrdersOfflineShell({
  businessId,
  outletId,
  outletName,
  takenBy,
}: {
  businessId: string;
  outletId: string;
  outletName: string;
  takenBy: string | null;
}) {
  const online = useOnline();
  // The address this copy was opened at (the copy itself was saved from /app/orders). Null while hydrating.
  const path = useSyncExternalStore(noSubscribe, () => window.location.pathname, () => null);
  const orderId = orderIdFromPath(path);
  const [order, setOrder] = useState<OfflineOrderRef | null | undefined>(undefined);

  useEffect(() => {
    if (!orderId) return;
    let live = true;
    void (async () => {
      const snapshot = await getCafeOfflineStore(businessId)?.loadSnapshot(outletId).catch(() => undefined);
      if (live) setOrder(findOfflineOrder(snapshot ?? null, orderId));
    })();
    return () => {
      live = false;
    };
  }, [businessId, outletId, orderId]);

  return (
    <div className="mx-auto w-full max-w-3xl space-y-3 p-3 sm:p-4">
      {orderId && order ? (
        <section className="rounded-xl border bg-background p-4">
          <p className="text-xs font-medium tracking-wide text-muted-foreground uppercase">Order, saved copy on this tablet</p>
          <h1 className="text-xl font-semibold">
            #{order.orderNo} · {kotWhere({ orderType: order.orderType, tableName: order.tableName, customerName: order.customerName, orderNo: order.orderNo })}
          </h1>
          <p className="mt-1 text-sm text-muted-foreground">
            Its dishes and bill show again when the internet is back. More dishes now: tap <strong>Add dishes to #{order.orderNo} offline</strong>. The KOT
            prints here and joins this order on the kitchen screen by itself later, once.
          </p>
        </section>
      ) : null}
      {orderId && order === null ? (
        <p role="status" className="rounded-xl border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-900">
          This order is not saved on this tablet, so it cannot be opened without internet. Take the dishes as a new order offline (pick its table): they
          join the table&apos;s running order when the tablet is back online.
        </p>
      ) : null}
      <CafeOfflineBar businessId={businessId} outletId={outletId} outletName={outletName} takenBy={takenBy} assumeOffline targetOrderId={orderId} />
      {orderId ? null : (
        <section className="rounded-xl border bg-background p-4 text-sm">
          <h2 className="flex items-center gap-2 text-base font-semibold">
            <WifiOff className="size-4 text-muted-foreground" aria-hidden />
            Orders, saved copy on this tablet
          </h2>
          <p className="mt-1 text-muted-foreground">
            Running orders show here again when the internet is back. Meanwhile tap <strong>New order offline</strong> for a takeaway or a table (more
            dishes for a table go on its running order). The KOT prints here and reaches the kitchen screen by itself later, once.
          </p>
        </section>
      )}
      <div className="flex flex-wrap gap-2">
        {orderId ? (
          <Button asChild variant="outline" className="h-10">
            <Link href="/app/orders" prefetch={false}>
              <ArrowLeft aria-hidden />
              All orders
            </Link>
          </Button>
        ) : null}
        {online ? (
          <Button className="h-10" variant="outline" onClick={() => window.location.reload()}>
            <RotateCw aria-hidden />
            {orderId ? "Open the full order" : "Open the full orders board"}
          </Button>
        ) : null}
      </div>
    </div>
  );
}
