"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { AlertTriangle, CloudUpload, Pencil, RotateCw, Trash2, WifiOff } from "lucide-react";
import { OfflineBanner } from "@/components/orders/offline-banner";
import { useOnline } from "@/components/orders/use-live";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { findOfflineOrder, kotWhere } from "@/lib/cafe/offline/queue";
import type { OfflineKot, OfflineOrderRef, OfflineTable } from "@/lib/cafe/offline/types";
import { formatPrice } from "@/lib/orders/picker";
import type { OrderMenu } from "@/lib/restaurant/types";
import { OfflineOrderSheet, type OfflineTarget } from "./offline-order-sheet";
import { useCafeOffline } from "./use-cafe-offline";

/**
 * The café's offline strip, on the orders board (new orders) and on an order
 * screen (more dishes for that order). Offline: one button to keep taking
 * orders. Back online: the KOTs saved on this tablet go to the kitchen screen by
 * themselves, and anything to check (a table another device had, money taken
 * offline) is listed with a one-tap fix.
 */
export function CafeOfflineBar({
  businessId,
  outletId,
  outletName,
  tables,
  menu,
  target,
  takenBy,
  assumeOffline = false,
  orders,
  targetOrderId = null,
}: {
  businessId: string;
  outletId: string;
  outletName: string;
  /** The board's tables as it shows them (saved for the next outage). */
  tables?: OfflineTable[];
  /** The order screen's menu (saved for the next outage). */
  menu?: OrderMenu;
  /** On an order screen: offline dishes go to this order. */
  target?: OfflineTarget | null;
  takenBy?: string | null;
  /** The saved offline copy of the Orders screen is showing (the server did not answer): offer offline orders even if the browser says online. */
  assumeOffline?: boolean;
  /** The board's running orders (saved for the next outage, so an order screen opens offline). */
  orders?: OfflineOrderRef[];
  /** The saved copy of an order screen: dishes go to this order when the tablet knows it. */
  targetOrderId?: string | null;
}) {
  const online = useOnline();
  const off = useCafeOffline({ businessId, outletId, online });
  const [open, setOpen] = useState(false);
  const [renaming, setRenaming] = useState<string | null>(null);
  const { keepSnapshot, refreshSnapshot, available } = off;

  // Keep the menu, tables and running orders this tablet needs for the next outage.
  // (A text key, so a parent that rebuilds the same order on every render does not save it again.)
  const ownKey = target ? JSON.stringify({ list: [target], replace: false }) : orders ? JSON.stringify({ list: orders, replace: true }) : "";
  useEffect(() => {
    if (!available || !online) return;
    const own = ownKey ? (JSON.parse(ownKey) as { list: OfflineOrderRef[]; replace: boolean }) : null;
    if (menu) void keepSnapshot(menu, tables ?? null, own);
    else if (tables) void keepSnapshot(null, tables, own).then(refreshSnapshot);
    else void refreshSnapshot();
  }, [available, online, menu, tables, ownKey, keepSnapshot, refreshSnapshot]);
  // The saved copy of an order screen: the order as this tablet last saw it.
  const resolvedTarget: OfflineTarget | null = target ?? (targetOrderId ? findOfflineOrder(off.snapshot, targetOrderId) : null);

  // No IndexedDB here (or still opening it): the plain offline notice.
  if (!available) return online ? null : <OfflineBanner online={false} />;
  const showOffline = !online || assumeOffline;
  if (!showOffline && off.waitingCount === 0 && off.attention.length === 0) return null;

  return (
    <div className="space-y-2">
      {showOffline ? (
        <div role="alert" className="flex flex-wrap items-center gap-2 rounded-xl border border-red-200 bg-red-50 px-3 py-2.5 text-sm text-red-900">
          <WifiOff className="size-4 shrink-0" aria-hidden />
          <p className="min-w-0 flex-1">
            <span className="font-semibold">{online ? "The orders board did not load." : "No internet."}</span> Keep taking orders: the KOT prints here as{" "}
            <strong>{off.deviceLabel ?? "this tablet"}-…</strong> and reaches the kitchen screen when you are back online.
            {off.waitingCount > 0 ? ` ${off.waitingCount} ${off.waitingCount === 1 ? "KOT is" : "KOTs are"} waiting on this tablet.` : ""}
          </p>
          <Button size="sm" className="h-10" onClick={() => setOpen(true)}>
            {resolvedTarget ? `Add dishes to #${resolvedTarget.orderNo} offline` : "New order offline"}
          </Button>
          {renaming === null ? (
            <Button size="sm" variant="ghost" className="h-10" aria-label="Rename this tablet" onClick={() => setRenaming(off.deviceLabel ?? "")}>
              <Pencil aria-hidden />
            </Button>
          ) : (
            <form
              className="flex items-center gap-1"
              onSubmit={(e) => {
                e.preventDefault();
                void off.renameDevice(renaming);
                setRenaming(null);
              }}
            >
              <Input
                aria-label="This tablet's name on offline KOTs"
                className="h-10 w-20 uppercase"
                maxLength={6}
                value={renaming}
                onChange={(e) => setRenaming(e.target.value)}
                autoFocus
              />
              <Button size="sm" type="submit" className="h-10">
                Save
              </Button>
            </form>
          )}
        </div>
      ) : off.waitingCount > 0 ? (
        <div role="status" className="flex flex-wrap items-center gap-2 rounded-xl border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-900">
          <CloudUpload className="size-4 shrink-0" aria-hidden />
          <p className="min-w-0 flex-1">
            {off.syncing ? "Sending" : "Waiting to send"} {off.waitingCount} offline {off.waitingCount === 1 ? "KOT" : "KOTs"} to the kitchen screen…
          </p>
          <Button size="sm" variant="outline" className="h-9" disabled={off.syncing} onClick={() => void off.syncNow()}>
            Send now
          </Button>
        </div>
      ) : null}

      {off.attention.length > 0 ? (
        <section aria-label="Offline KOTs to check" className="rounded-xl border bg-background p-3 text-sm">
          <h3 className="mb-2 flex items-center gap-1.5 font-semibold">
            <AlertTriangle className="size-4 text-amber-600" aria-hidden />
            Offline KOTs to check ({off.attention.length})
          </h3>
          <ul className="divide-y">
            {off.attention.map((kot) => (
              <AttentionRow key={kot.id} kot={kot} onDone={() => void off.done(kot.id)} onRetry={() => void off.retry(kot.id)} onRemove={() => void off.remove(kot.id)} />
            ))}
          </ul>
        </section>
      ) : null}

      <OfflineOrderSheet
        open={open}
        onClose={() => setOpen(false)}
        menu={off.snapshot?.menu ?? menu ?? null}
        tables={tables ?? off.snapshot?.tables ?? []}
        target={resolvedTarget}
        outletName={outletName}
        takenBy={takenBy ?? null}
        onSend={off.add}
      />
    </div>
  );
}

function AttentionRow({ kot, onDone, onRetry, onRemove }: { kot: OfflineKot; onDone: () => void; onRetry: () => void; onRemove: () => void }) {
  const where = kotWhere(kot);
  if (kot.status === "failed") {
    return (
      <li className="flex flex-wrap items-center gap-2 py-2">
        <p className="min-w-0 flex-1">
          <strong>KOT {kot.label}</strong> · {where}: not sent. {kot.lastError}
        </p>
        <Button size="sm" variant="outline" className="h-9" onClick={onRetry}>
          <RotateCw aria-hidden />
          Try again
        </Button>
        <Button
          size="sm"
          variant="ghost"
          className="h-9 text-destructive"
          onClick={() => {
            if (window.confirm(`Remove KOT ${kot.label} from this tablet? It will not reach the orders board.`)) onRemove();
          }}
        >
          <Trash2 aria-hidden />
          Remove
        </Button>
      </li>
    );
  }
  const r = kot.result;
  return (
    <li className="space-y-1.5 py-2">
      <p>
        <strong>KOT {kot.label}</strong> · {where} → order #{r?.orderNo} (KOT #{r?.kotNo})
      </p>
      {(r?.notes ?? []).map((n) => (
        <p key={n} className="text-amber-800">
          {n}
        </p>
      ))}
      {kot.paid ? (
        <p className="text-amber-800">
          Paid offline: {kot.paid.mode === "cash" ? "cash" : "UPI, check it arrived"} about {formatPrice(kot.paid.amountPaise)}. Take the payment on the order to make
          the bill.
        </p>
      ) : null}
      <div className="flex flex-wrap gap-2">
        {r ? (
          <Button asChild size="sm" variant="outline" className="h-9">
            <Link href={kot.paid ? `/app/orders/${r.orderId}/settle` : `/app/orders/${r.orderId}`}>{kot.paid ? "Take the payment" : `Open order #${r.orderNo}`}</Link>
          </Button>
        ) : null}
        <Button size="sm" variant="ghost" className="h-9" onClick={onDone}>
          Done
        </Button>
      </div>
    </li>
  );
}
