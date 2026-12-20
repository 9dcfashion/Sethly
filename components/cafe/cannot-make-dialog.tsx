"use client";

import { useState } from "react";
import { asksVoidQuantity, VoidQuantity } from "@/components/both/void-quantity";
import { ReasonDialog } from "@/components/orders/reason-dialog";
import { Checkbox } from "@/components/ui/checkbox";
import { Label } from "@/components/ui/label";
import { sharedLabel, strikeParts } from "@/lib/cafe/kds-parts";
import { formatQty } from "@/lib/money";

export const CANNOT_MAKE_REASONS = ["Out of stock", "Ran out of an ingredient", "Machine not working", "Too busy to make it"] as const;

export interface CannotMakeItem {
  id: string;
  name: string;
  quantity: number;
  part_ids?: string[];
  part_qty?: number[];
  shared_by?: number | null;
}

/**
 * The kitchen cannot make a dish it got: how many (1 of 3 ice creams), why
 * (one tap), and "sold out for today" (on by default). The dish comes off the
 * bill at once and the waiters' screens show an alert until a waiter taps OK.
 */
export function CannotMakeDialog({
  item,
  pending,
  onOpenChange,
  onConfirm,
}: {
  item: CannotMakeItem | null;
  pending: boolean;
  onOpenChange: (open: boolean) => void;
  /** One call per entry (a dish split over bills can need two: whole parts, then part of one). */
  onConfirm: (args: { strikes: Array<{ itemIds: string[]; quantity: number | null }>; reason: string; soldOut: boolean }) => void;
}) {
  const [qty, setQty] = useState(1);
  const [soldOut, setSoldOut] = useState(true);
  const [shown, setShown] = useState<string | null>(null);
  // A fresh choice for each dish.
  if (item && item.id !== shown) {
    setShown(item.id);
    setQty(1);
    setSoldOut(true);
  }
  const parts = item?.part_ids && item.part_ids.length > 1 ? item.part_ids : null;
  const shared = item ? sharedLabel(item) : null;
  // A shared dish is struck whole; a dish split over bills (2 + 1 ice creams) still asks how many (D05).
  const asks = !!item && !shared && asksVoidQuantity(item.quantity) && (!parts || item.part_qty?.length === parts.length);
  return (
    <ReasonDialog
      open={item !== null}
      onOpenChange={onOpenChange}
      pending={pending}
      destructive
      presets={CANNOT_MAKE_REASONS}
      title={item ? `Can't make ${formatQty(asks ? qty : item.quantity)} × ${item.name}${shared ? ` (${shared})` : ""}?` : ""}
      description="It comes off the bill, and the waiter's phone and the order screen show it so they can offer something else."
      confirmLabel="Can't make it"
      onConfirm={(reason) => {
        if (!item) return;
        const some = asks && qty < item.quantity;
        onConfirm({
          strikes: !some
            ? [{ itemIds: parts ?? [item.id], quantity: null }]
            : parts && item.part_qty
              ? strikeParts(parts, item.part_qty, qty)
              : [{ itemIds: [item.id], quantity: qty }],
          reason,
          soldOut,
        });
      }}
    >
      {asks && item ? <VoidQuantity value={qty} max={item.quantity} onChange={setQty} /> : null}
      <Label className="flex min-h-11 items-center gap-3 rounded-xl border px-3 py-2 text-sm font-medium">
        <Checkbox checked={soldOut} onCheckedChange={(v) => setSoldOut(v === true)} />
        Mark it sold out for today (no more orders for it)
      </Label>
    </ReasonDialog>
  );
}
