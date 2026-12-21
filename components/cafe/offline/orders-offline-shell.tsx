"use client";

import { RotateCw, WifiOff } from "lucide-react";
import { useOnline } from "@/components/orders/use-live";
import { Button } from "@/components/ui/button";
import { CafeOfflineBar } from "./cafe-offline-bar";

/**
 * The Orders screen as the tablet keeps it for an outage (served by the service
 * worker when the server does not answer; app/sw.ts). It holds no orders: the
 * strip takes new orders, or more dishes for a table, from the menu and tables
 * saved on this tablet, prints the KOT here and sends it when the internet is back.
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
  return (
    <div className="mx-auto w-full max-w-3xl space-y-3 p-3 sm:p-4">
      <CafeOfflineBar businessId={businessId} outletId={outletId} outletName={outletName} takenBy={takenBy} assumeOffline />
      <section className="rounded-xl border bg-background p-4 text-sm">
        <h2 className="flex items-center gap-2 text-base font-semibold">
          <WifiOff className="size-4 text-muted-foreground" aria-hidden />
          Orders, saved copy on this tablet
        </h2>
        <p className="mt-1 text-muted-foreground">
          Running orders show here again when the internet is back. Meanwhile tap <strong>New order offline</strong> for a takeaway or a table (more dishes for
          a table go on its running order). The KOT prints here and reaches the kitchen screen by itself later, once.
        </p>
        {online ? (
          <Button className="mt-3 h-10" variant="outline" onClick={() => window.location.reload()}>
            <RotateCw aria-hidden />
            Open the full orders board
          </Button>
        ) : null}
      </section>
    </div>
  );
}
