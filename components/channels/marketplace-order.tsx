"use client";

import { useState } from "react";
import { AlertTriangle, Globe, Loader2, X } from "lucide-react";
import { Field, NativeSelect } from "@/components/shared/field";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { recordChannelCancelAction } from "@/lib/channels/actions";
import { cancelledItems, deliveryStateFor, normaliseChannelRef, oversoldLines } from "@/lib/channels/marketplace";
import { PLACE_OF_SUPPLY_STATES, stateLabel } from "@/lib/gst/states";
import type { CartChannelOrder, CartState } from "@/lib/pos/types";
import { useAction } from "@/lib/use-action";
import { cn } from "@/lib/utils";

type Marketplace = { id: string; name: string };

/** Put the order on the cart: the marketplace, its order number, and where the goods go (IGST when another state). */
function withOrder(cart: CartState, order: CartChannelOrder | null, sellerStateCode: string): CartState {
  return { ...cart, channelOrder: order, deliveryStateCode: order ? deliveryStateFor(order, sellerStateCode) : cart.channelOrder ? null : cart.deliveryStateCode };
}

/**
 * "Online order" on the billing screen: one small form (marketplace, its order
 * number, the state it ships to). The bill is then made for that order and paid
 * on the marketplace with one tap; the tax follows the ship-to state by itself.
 */
export function MarketplaceOrderButton({
  marketplaces,
  cart,
  sellerStateCode,
  onCart,
  className,
}: {
  marketplaces: Marketplace[];
  cart: CartState;
  sellerStateCode: string;
  onCart: (cart: CartState) => void;
  className?: string;
}) {
  const [open, setOpen] = useState(false);
  if (marketplaces.length === 0) return null;
  return (
    <>
      <Button type="button" variant="outline" className={className} onClick={() => setOpen(true)} title="Bill an order from Amazon, Flipkart or ONDC">
        <Globe aria-hidden /> {cart.channelOrder ? `${cart.channelOrder.channelName} order` : "Online order"}
      </Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="sm:max-w-md">
          {open ? (
            <OrderForm
              marketplaces={marketplaces}
              initial={cart.channelOrder ?? null}
              sellerStateCode={sellerStateCode}
              onSave={(order) => {
                onCart(withOrder(cart, order, sellerStateCode));
                setOpen(false);
              }}
            />
          ) : null}
        </DialogContent>
      </Dialog>
    </>
  );
}

function OrderForm({
  marketplaces,
  initial,
  sellerStateCode,
  onSave,
}: {
  marketplaces: Marketplace[];
  initial: CartChannelOrder | null;
  sellerStateCode: string;
  onSave: (order: CartChannelOrder) => void;
}) {
  const [channelId, setChannelId] = useState(initial?.channelId ?? marketplaces[0].id);
  const [ref, setRef] = useState(initial?.ref ?? "");
  const [shipTo, setShipTo] = useState(initial?.shipToState ?? sellerStateCode);
  const [error, setError] = useState<string | null>(null);
  const channel = marketplaces.find((m) => m.id === channelId) ?? marketplaces[0];

  return (
    <form
      noValidate
      className="grid gap-4"
      onSubmit={(e) => {
        e.preventDefault();
        const clean = normaliseChannelRef(ref);
        if (!clean) return setError(`Type the ${channel.name} order number as it shows there`);
        onSave({ channelId: channel.id, channelName: channel.name, ref: clean, shipToState: shipTo || null });
      }}
    >
      <DialogHeader>
        <DialogTitle>Online order</DialogTitle>
        <DialogDescription>The bill is made for this order and paid on the marketplace (it pays you in its payout).</DialogDescription>
      </DialogHeader>
      <div className="flex flex-wrap gap-2" role="radiogroup" aria-label="Marketplace">
        {marketplaces.map((m) => (
          <button
            key={m.id}
            type="button"
            role="radio"
            aria-checked={m.id === channelId}
            onClick={() => setChannelId(m.id)}
            className={cn(
              "inline-flex min-h-11 items-center rounded-full border px-4 text-sm font-semibold",
              m.id === channelId ? "border-navy bg-navy text-white" : "bg-background hover:bg-muted",
            )}
          >
            {m.name}
          </button>
        ))}
      </div>
      <Field label={`${channel.name} order number`} htmlFor="mp-ref" required error={error}>
        <Input id="mp-ref" autoFocus maxLength={44} className="h-11" value={ref} onChange={(e) => (setRef(e.target.value), setError(null))} />
      </Field>
      <Field
        label="Ships to"
        htmlFor="mp-state"
        hint={shipTo && shipTo !== sellerStateCode ? "Another state: the bill charges IGST." : "Your own state: CGST + SGST."}
      >
        <NativeSelect id="mp-state" className="h-11" value={shipTo} onChange={(e) => setShipTo(e.target.value)}>
          {PLACE_OF_SUPPLY_STATES.map((s) => (
            <option key={s.code} value={s.code}>
              {s.name} ({s.code})
            </option>
          ))}
        </NativeSelect>
      </Field>
      <DialogFooter>
        <Button type="submit" size="lg">
          Bill this order
        </Button>
      </DialogFooter>
    </form>
  );
}

/**
 * Under the search box while a marketplace order is on the bill: what it is, a
 * way to take it off, and when the shop no longer has an item (sold at the
 * counter meanwhile), a one-tap "cancelled: out of stock" that keeps the reason
 * and makes no bill.
 */
export function MarketplaceOrderStrip({
  cart,
  outletId,
  sellerStateCode,
  onCart,
  onCancelled,
  className,
}: {
  cart: CartState;
  outletId: string;
  sellerStateCode: string;
  onCart: (cart: CartState) => void;
  onCancelled: () => void;
  className?: string;
}) {
  const { run, pending } = useAction();
  const order = cart.channelOrder;
  if (!order) return null;
  const short = oversoldLines(cart.lines);
  return (
    <div className={cn("grid gap-2", className)}>
      <div className="flex flex-wrap items-center gap-2 rounded-lg border border-sky-200 bg-sky-50 px-3 py-2 text-sm text-sky-900">
        <Globe className="size-4 shrink-0" aria-hidden />
        <span className="min-w-0 flex-1">
          <strong>{order.channelName}</strong> order {order.ref} · ships to {stateLabel(order.shipToState ?? sellerStateCode)} · paid on {order.channelName}
        </span>
        <Button type="button" size="sm" variant="ghost" onClick={() => onCart(withOrder(cart, null, sellerStateCode))} aria-label="Not an online order">
          <X aria-hidden /> Remove
        </Button>
      </div>
      {short.length > 0 ? (
        <div className="flex flex-wrap items-center gap-2 rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 text-sm text-amber-900" role="alert">
          <AlertTriangle className="size-4 shrink-0" aria-hidden />
          <span className="min-w-0 flex-1">
            Oversold: {short.map((l) => l.name).join(", ")} {short.length === 1 ? "is" : "are"} no longer in stock. Cancel the order on {order.channelName} and record it here.
          </span>
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={pending}
            onClick={() =>
              run(
                () =>
                  recordChannelCancelAction({
                    outlet_id: outletId,
                    channel_id: order.channelId,
                    channel_order_ref: order.ref,
                    reason: "out_of_stock",
                    items: cancelledItems(cart.lines),
                  }),
                { success: `${order.channelName} order ${order.ref} recorded as cancelled: out of stock. No bill was made.`, onSuccess: onCancelled },
              )
            }
          >
            {pending ? <Loader2 className="animate-spin" aria-hidden /> : null}
            Cancelled: out of stock
          </Button>
        </div>
      ) : null}
    </div>
  );
}
