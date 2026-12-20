"use client";

import { useId } from "react";
import { Loader2, Minus, Package, Plus, Scale, ShoppingBag, Trash2, UtensilsCrossed } from "lucide-react";
import { formatRate } from "@/lib/gst";
import { mrpNote, quantityWithUnit } from "@/lib/both/shelf";
import { formatQty } from "@/lib/money";
import { lineValue } from "@/lib/orders/order-lines";
import { RESTAURANT_SERVICE_GST_RATE } from "@/lib/restaurant/bill";
import { formatPrice } from "@/lib/orders/picker";
import { unitShort } from "@/lib/recipes/units";
import { itemDisplayName } from "@/lib/restaurant/labels";
import type { OrderItemRow } from "@/lib/restaurant/types";
import { cn } from "@/lib/utils";

export interface ShelfLineHandlers {
  onStep: (item: OrderItemRow, delta: number) => void;
  /** A weighed item: type the weight again. */
  onEdit: (item: OrderItemRow) => void;
  onRemove: (item: OrderItemRow) => void;
  /** Café: served at the table (restaurant service) or taken away (goods). Absent: no switch. */
  onServed?: (item: OrderItemRow, served: boolean) => void;
}

/**
 * Shelf goods on the order panel: handed over at the counter, never sent to
 * the kitchen, paid with the food on the same bill. Counted items step by one;
 * a weighed item opens its weight.
 */
export function ShelfLines({
  items,
  adding,
  quantityOf,
  mrpOf,
  decimalOf,
  editable,
  handlers,
}: {
  items: OrderItemRow[];
  /** Adds on their way to the server: label and quantity. */
  adding: Array<{ key: string; label: string }>;
  quantityOf: (item: OrderItemRow) => number;
  /** Printed MRP of a product (from the shelf list), when known. */
  mrpOf: (productId: string | null) => number | null;
  /** The unit takes decimals (kg, litre). */
  decimalOf: (item: OrderItemRow) => boolean;
  editable: boolean;
  handlers: ShelfLineHandlers;
}) {
  const heading = useId();
  if (items.length === 0 && adding.length === 0) return null;
  return (
    <section aria-labelledby={heading} className="mb-4">
      <h3 id={heading} className="mb-2 flex items-center gap-1.5 text-xs font-semibold tracking-wide text-muted-foreground uppercase">
        <Package className="size-3.5" aria-hidden />
        From the shelf · handed over
      </h3>
      <ul className="grid gap-2">
        {items.map((item) => (
          <ShelfLine
            key={item.id}
            item={item}
            quantity={quantityOf(item)}
            mrp={mrpOf(item.product_id)}
            weighed={decimalOf(item)}
            editable={editable}
            handlers={handlers}
          />
        ))}
        {adding.map((a) => (
          <li key={a.key} className="flex items-center gap-2 rounded-xl border border-dashed bg-background px-3 py-2.5 text-sm text-muted-foreground">
            <Loader2 className="size-4 animate-spin" aria-hidden />
            Adding {a.label}…
          </li>
        ))}
      </ul>
    </section>
  );
}

function ShelfLine({
  item,
  quantity,
  mrp,
  weighed,
  editable,
  handlers,
}: {
  item: OrderItemRow;
  quantity: number;
  mrp: number | null;
  weighed: boolean;
  editable: boolean;
  handlers: ShelfLineHandlers;
}) {
  const name = itemDisplayName(item);
  const note = mrpNote(item.unit_price_paise, mrp);
  const minusRemoves = quantity <= 1;
  const iconButton =
    "flex size-11 shrink-0 items-center justify-center rounded-xl border bg-background outline-none hover:bg-muted focus-visible:ring-3 focus-visible:ring-ring/50 disabled:opacity-40";
  return (
    <li className="rounded-xl border border-dashed bg-background p-2.5">
      <div className="flex items-start gap-2">
        <div className="min-w-0 flex-1">
          <p className="leading-snug font-medium [overflow-wrap:anywhere]">{name}</p>
          <p className="tabular flex flex-wrap items-center gap-x-2 text-xs text-muted-foreground">
            <span>
              {weighed ? quantityWithUnit(quantity, item.unit_code) : formatQty(quantity)} × {formatPrice(item.unit_price_paise)}
              {weighed ? `/${unitShort(item.unit_code)}` : ""}
            </span>
            <span>{item.restaurant_service ? `Served at the table · GST ${formatRate(RESTAURANT_SERVICE_GST_RATE)}` : `GST ${formatRate(item.gst_rate)}`}</span>
            {note ? <span className={cn(note.above && "rounded bg-red-100 px-1 font-semibold text-red-700")}>{note.text}</span> : null}
            {item.bill_no > 1 ? <span className="font-medium text-foreground">Bill {item.bill_no}</span> : null}
          </p>
          {item.is_comp ? <p className="text-xs font-medium text-emerald-700">Free{item.comp_reason ? `: ${item.comp_reason}` : ""}</p> : null}
        </div>
        <p className="tabular shrink-0 text-sm font-semibold">{item.is_comp ? "Free" : formatPrice(lineValue(item, quantity))}</p>
      </div>
      <div className="mt-2 flex items-center gap-1.5">
        {weighed ? (
          <button
            type="button"
            disabled={!editable}
            onClick={() => handlers.onEdit(item)}
            aria-label={`Change the weight of ${name}`}
            className="inline-flex h-11 items-center gap-1.5 rounded-xl border bg-background px-3 text-sm font-semibold outline-none hover:bg-muted focus-visible:ring-3 focus-visible:ring-ring/50 disabled:opacity-40"
          >
            <Scale className="size-4" aria-hidden />
            <span className="tabular">{quantityWithUnit(quantity, item.unit_code)}</span>
          </button>
        ) : (
          <>
            <button
              type="button"
              disabled={!editable}
              aria-label={minusRemoves ? `Put back ${name}` : `One less ${name}`}
              onClick={() => (minusRemoves ? handlers.onRemove(item) : handlers.onStep(item, -1))}
              className={iconButton}
            >
              {minusRemoves ? <Trash2 className="size-5 text-destructive" aria-hidden /> : <Minus className="size-5" aria-hidden />}
            </button>
            <span className="tabular w-10 text-center text-lg font-semibold" aria-label={`Quantity ${formatQty(quantity)}`}>
              {formatQty(quantity)}
            </span>
            <button
              type="button"
              disabled={!editable || quantity >= 9999}
              aria-label={`One more ${name}`}
              onClick={() => handlers.onStep(item, 1)}
              className={iconButton}
            >
              <Plus className="size-5" aria-hidden />
            </button>
          </>
        )}
        {handlers.onServed && !item.is_comp ? (
          <button
            type="button"
            disabled={!editable}
            aria-pressed={!!item.restaurant_service}
            onClick={() => handlers.onServed?.(item, !item.restaurant_service)}
            className={cn(
              "inline-flex h-11 items-center gap-1 rounded-xl border px-2.5 text-xs font-semibold outline-none focus-visible:ring-3 focus-visible:ring-ring/50 disabled:opacity-40",
              item.restaurant_service ? "border-emerald-300 bg-emerald-50 text-emerald-800" : "bg-background text-muted-foreground hover:bg-muted",
            )}
          >
            {item.restaurant_service ? <UtensilsCrossed className="size-4" aria-hidden /> : <ShoppingBag className="size-4" aria-hidden />}
            {item.restaurant_service ? "At the table" : "Take away"}
          </button>
        ) : null}
        {weighed || !minusRemoves ? (
          <button
            type="button"
            disabled={!editable}
            aria-label={`Put back ${name}`}
            onClick={() => handlers.onRemove(item)}
            className={cn(iconButton, "ml-auto border-transparent")}
          >
            <Trash2 className="size-5 text-muted-foreground" aria-hidden />
          </button>
        ) : null}
      </div>
    </li>
  );
}
