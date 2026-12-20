"use client";

import Link from "next/link";
import { useRef, useState } from "react";
import { Bike, Loader2, Smartphone } from "lucide-react";
import { toast } from "sonner";
import { useOnline } from "@/components/orders/use-live";
import { useOrderAction } from "@/components/orders/use-order-action";
import { Field } from "@/components/shared/field";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { openChannelOrderAction } from "@/lib/channels/actions";
import { newClientUuid } from "@/lib/pos/uuid";
import { useAppRouter } from "@/lib/use-app-router";
import { cn } from "@/lib/utils";

/**
 * The orders board's app buttons: tap "Swiggy", paste or type its order
 * number, Enter: the order opens with Swiggy prices, ready for its dishes.
 * Entering the same number twice opens the order already there.
 */
export function AppOrderButtons({
  outletId,
  apps,
  brands,
  deliveries,
  startWith = null,
}: {
  outletId: string;
  apps: Array<{ id: string; name: string }>;
  brands: Array<{ id: string; name: string; color: string }>;
  /** Link to the delivery board (own riders and app pickups). */
  deliveries: boolean;
  /** Open the number dialog for this app at once (the payout check's "Add it" for an order we never entered). */
  startWith?: { appId: string; ref: string } | null;
}) {
  const router = useAppRouter();
  const online = useOnline();
  const act = useOrderAction();
  const [app, setApp] = useState<{ id: string; name: string } | null>(() => apps.find((a) => a.id === startWith?.appId) ?? null);
  const [ref, setRef] = useState(startWith?.ref ?? "");
  const [brand, setBrand] = useState<string | null>(() => (startWith && brands.length === 1 ? brands[0].id : null));
  const [name, setName] = useState("");
  // One request id per opening of the dialog: a double tap opens one order.
  const request = useRef<string | null>(null);

  function start(a: { id: string; name: string }) {
    request.current = null;
    setApp(a);
    setRef("");
    setName("");
    setBrand(brands.length === 1 ? brands[0].id : null);
  }

  function submit() {
    if (!app) return;
    request.current ??= newClientUuid();
    act.run(
      () =>
        openChannelOrderAction({
          client_uuid: request.current,
          outlet_id: outletId,
          channel_id: app.id,
          channel_order_ref: ref,
          brand_id: brand,
          customer_name: name,
        }),
      {
        onSuccess: (order) => {
          if (order.existing) toast.info(`${app.name} order ${ref.trim()} is already entered: opened order #${order.order_no}`);
          setApp(null);
          router.push(`/app/orders/${order.id}`);
        },
      },
    );
  }

  return (
    <>
      {apps.map((a) => (
        <Button key={a.id} size="lg" variant="outline" className="h-14 flex-1 rounded-xl text-base sm:flex-none sm:px-5" disabled={!online || act.pending} onClick={() => start(a)}>
          <Smartphone aria-hidden />
          {a.name}
        </Button>
      ))}
      {deliveries ? (
        <Link
          href="/app/orders/deliveries"
          className="inline-flex h-11 items-center gap-1.5 rounded-lg px-3 text-sm font-medium text-muted-foreground outline-none hover:bg-muted hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50"
        >
          <Bike className="size-4" aria-hidden />
          Deliveries
        </Link>
      ) : null}

      <Dialog open={!!app} onOpenChange={(open) => !open && !act.pending && setApp(null)}>
        <DialogContent className="sm:max-w-md">
          <form
            noValidate
            className="grid gap-4"
            onSubmit={(e) => {
              e.preventDefault();
              submit();
            }}
          >
            <DialogHeader>
              <DialogTitle>New {app?.name} order</DialogTitle>
              <DialogDescription>Paste or type the order number from the {app?.name} tablet. Dishes take the {app?.name} price.</DialogDescription>
            </DialogHeader>
            <Field label={`${app?.name ?? "App"} order number`} htmlFor="app-order-ref" hint="It is printed on the KOT, so the rider can match it.">
              <Input
                id="app-order-ref"
                autoFocus
                autoComplete="off"
                inputMode="text"
                placeholder="e.g. 123456789"
                className="h-12 text-lg tabular-nums"
                value={ref}
                onChange={(e) => setRef(e.target.value)}
              />
            </Field>
            {brands.length > 1 ? (
              <div role="radiogroup" aria-label="Brand" className="flex flex-wrap gap-2">
                {brands.map((b) => (
                  <button
                    key={b.id}
                    type="button"
                    role="radio"
                    aria-checked={brand === b.id}
                    onClick={() => setBrand(brand === b.id ? null : b.id)}
                    className={cn(
                      "min-h-10 rounded-full border-2 px-3 text-sm font-semibold outline-none focus-visible:ring-3 focus-visible:ring-ring/50",
                      brand === b.id ? "text-white" : "bg-background",
                    )}
                    style={{ borderColor: b.color, background: brand === b.id ? b.color : undefined }}
                  >
                    {b.name}
                  </button>
                ))}
              </div>
            ) : null}
            <Field label="Customer name (optional)" htmlFor="app-order-name">
              <Input id="app-order-name" autoComplete="off" maxLength={100} className="h-11" value={name} onChange={(e) => setName(e.target.value)} />
            </Field>
            <DialogFooter>
              <Button type="submit" size="lg" variant="brand" disabled={act.pending || !online}>
                {act.pending ? <Loader2 className="animate-spin" aria-hidden /> : null}
                Start and add dishes
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </>
  );
}
