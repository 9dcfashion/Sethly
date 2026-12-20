"use client";

import { useId } from "react";
import {
  ChefHat,
  ChevronDown,
  Gift,
  HandPlatter,
  Loader2,
  Minus,
  MoreVertical,
  Plus,
  Printer,
  ReceiptText,
  StickyNote,
  Trash2,
  Undo2,
  UtensilsCrossed,
  XCircle,
} from "lucide-react";
import { VegMark } from "@/components/restaurant/veg-mark";
import { StatusBadge } from "@/components/shared/status-badge";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { formatQty } from "@/lib/money";
import { type GroupedItems, type OrderTotals, isOrderLevelVoid, lineValue, modifierText } from "@/lib/orders/order-lines";
import { formatPrice } from "@/lib/orders/picker";
import { lineOfferLabel } from "@/lib/cafe/happy-hour";
import type { PaidSoFar } from "@/lib/cafe/paid-bills";
import { formatClock } from "@/lib/orders/time";
import { billBreakdown } from "@/lib/settle/breakdown";
import { ITEM_STATUS, itemDisplayName } from "@/lib/restaurant/labels";
import type { FoodType, OrderItemRow, OrderRow } from "@/lib/restaurant/types";
import { cn } from "@/lib/utils";

export interface PanelHandlers {
  onStep: (item: OrderItemRow, delta: number) => void;
  onRemove: (item: OrderItemRow) => void;
  onNote: (item: OrderItemRow) => void;
  onVoid: (item: OrderItemRow) => void;
  onComp: (item: OrderItemRow) => void;
  onUncomp: (item: OrderItemRow) => void;
  onServe: (item: OrderItemRow) => void;
  onSend: () => void;
  onPrintCheck: () => void;
  /** Saves anything still on its way, then opens the settle screen. */
  onPay: () => void;
  onHandOver: () => void;
  onServeReady: () => void;
}

export interface PanelState {
  order: OrderRow;
  grouped: GroupedItems;
  totals: OrderTotals;
  /** A split table where some guests paid: their dishes are marked paid, the total is what is still to pay. */
  paidSoFar?: PaidSoFar | null;
  foodTypes: ReadonlyMap<string, FoodType | null>;
  /** Quantity shown for a line (a change being saved wins over the server's). */
  quantityOf: (item: OrderItemRow) => number;
  /** Taps on their way to the server: label and quantity. */
  adding: Array<{ key: string; label: string; quantity: number }>;
  /** Lines can be changed (order open / waiting, device online). */
  editable: boolean;
  online: boolean;
  saving: boolean;
  sending: boolean;
  busy: boolean;
  canVoid: boolean;
  canSettle: boolean;
  /** Lines waiting for "Send to kitchen" (including taps on the way). */
  unsentCount: number;
  readyCount: number;
  /** Ready food can be handed over (token orders) instead of served one by one. */
  handOver: boolean;
  /** The outlet prints KOT slips from the device that sends them. */
  kotPrint: boolean;
  kotPrintHref: (kotId: string) => string;
  /** Shown under the dishes (the guest's reward points); renders nothing when empty. */
  rewards?: React.ReactNode;
  /** Shelf goods on a shop-and-café counter (components/both/shelf-lines.tsx), above the KOTs. */
  shelfSection?: React.ReactNode;
  /** Shelf lines on the order (and on their way), and how many items they hold. */
  shelfCount?: number;
  shelfQuantity?: number;
}

/** The order itself: lines not sent yet, lines by KOT, totals and the main buttons. */
export function OrderPanel({ state, handlers, onClose }: { state: PanelState; handlers: PanelHandlers; onClose?: () => void }) {
  const { order, grouped, totals } = state;
  // The panel is on screen twice on a phone (side panel, hidden, and the sheet): ids must differ.
  const unsentHeading = useId();
  const closed = order.status === "settled" || order.status === "cancelled";
  const lineActions = state.canVoid && (order.status === "open" || order.status === "billed");
  const empty =
    grouped.unsent.length === 0 && grouped.kots.length === 0 && grouped.dropped.length === 0 && state.adding.length === 0 && !state.shelfCount;
  const pending = order.status === "pending";
  const dishCount = [...grouped.unsent, ...grouped.kots.flatMap((g) => g.items)]
    .filter((i) => i.status !== "void")
    .reduce((sum, i) => sum + state.quantityOf(i), state.shelfQuantity ?? 0);

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex h-12 shrink-0 items-center gap-2 border-b px-3">
        <h2 className="text-base font-semibold">
          Order
          {dishCount > 0 ? (
            <span className="tabular ml-1.5 text-sm font-normal text-muted-foreground">
              {formatQty(dishCount)} {dishCount === 1 ? "item" : "items"}
            </span>
          ) : null}
        </h2>
        <span className="ml-auto inline-flex items-center gap-1">
          {state.saving ? (
            <span className="inline-flex items-center gap-1.5 text-xs text-muted-foreground" role="status">
              <Loader2 className="size-3.5 animate-spin" aria-hidden />
              Saving…
            </span>
          ) : null}
          {onClose ? (
            <Button type="button" variant="ghost" size="icon" className="-mr-2 size-11" aria-label="Back to the menu" onClick={onClose}>
              <ChevronDown aria-hidden />
            </Button>
          ) : null}
        </span>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain p-3">
        {empty ? (
          <div className="flex flex-col items-center px-4 py-10 text-center">
            <div className="mb-3 flex size-12 items-center justify-center rounded-full bg-muted">
              <UtensilsCrossed className="size-6 text-muted-foreground" aria-hidden />
            </div>
            <p className="font-medium">No dishes yet</p>
            <p className="mt-1 text-sm text-muted-foreground">Tap a dish on the menu to add it.</p>
          </div>
        ) : null}

        {grouped.unsent.length > 0 || state.adding.length > 0 ? (
          <section aria-labelledby={unsentHeading} className="mb-4">
            <h3 id={unsentHeading} className="mb-2 text-xs font-semibold tracking-wide text-muted-foreground uppercase">
              {pending ? "Waiting to accept" : "Not sent to the kitchen yet"}
            </h3>
            <ul className="grid gap-2">
              {grouped.unsent.map((item) => (
                <UnsentLine
                  key={item.id}
                  item={item}
                  // Added by the guest from the table QR (no staff member): waits here for Send.
                  fromGuest={!pending && item.created_by === null}
                  quantity={state.quantityOf(item)}
                  food={item.product_id ? (state.foodTypes.get(item.product_id) ?? null) : null}
                  editable={state.editable}
                  handlers={handlers}
                />
              ))}
              {state.adding.map((a) => (
                <li key={a.key} className="flex items-center gap-2 rounded-xl border border-dashed bg-background px-3 py-2.5 text-sm text-muted-foreground">
                  <Loader2 className="size-4 animate-spin" aria-hidden />
                  Adding {formatQty(a.quantity)} × {a.label}…
                </li>
              ))}
            </ul>
          </section>
        ) : null}

        {state.shelfSection}

        {grouped.kots.map((group) => (
          <section key={group.kot?.id ?? "earlier"} className="mb-4" aria-label={group.kot ? `KOT ${group.kot.kot_no}` : "Earlier items"}>
            <div className="mb-1 flex items-center justify-between gap-2">
              <h3 className="text-xs font-semibold tracking-wide text-muted-foreground uppercase">
                {group.kot ? `KOT #${group.kot.kot_no} · ${formatClock(group.kot.created_at)}` : "Sent to the kitchen"}
                {group.kot && group.kot.created_by === null ? (
                  // Sent by a guest's QR order (automatic mode): no staff device printed a slip for it.
                  <span className="ml-1.5 rounded bg-saffron px-1 py-px text-[10px] font-bold tracking-normal text-navy normal-case">
                    From guest{state.kotPrint ? " · not auto-printed" : ""}
                  </span>
                ) : null}
              </h3>
              {group.kot ? (
                <a
                  href={state.kotPrintHref(group.kot.id)}
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex h-9 items-center gap-1 rounded-lg px-2 text-xs font-medium text-muted-foreground outline-none hover:bg-muted hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50"
                >
                  <Printer className="size-3.5" aria-hidden />
                  Print
                </a>
              ) : null}
            </div>
            <ul className="divide-y rounded-xl border bg-background">
              {group.items.map((item) => (
                <SentLine
                  key={item.id}
                  item={item}
                  food={item.product_id ? (state.foodTypes.get(item.product_id) ?? null) : null}
                  actions={lineActions && item.status !== "void" && state.online && !state.paidSoFar?.paidBillNos.includes(item.bill_no)}
                  canServe={item.status === "ready" && order.status !== "cancelled" && state.online}
                  paidBill={state.paidSoFar?.paidBillNos.includes(item.bill_no) ? item.bill_no : null}
                  handlers={handlers}
                />
              ))}
            </ul>
          </section>
        ))}

        {grouped.dropped.length > 0 ? (
          <section className="mb-4" aria-label="Cancelled before the kitchen">
            <h3 className="mb-1 text-xs font-semibold tracking-wide text-muted-foreground uppercase">Cancelled before the kitchen</h3>
            <ul className="divide-y rounded-xl border bg-background">
              {grouped.dropped.map((item) => (
                <li key={item.id} className="flex items-start gap-2 px-3 py-2 text-sm text-muted-foreground line-through">
                  <span className="tabular">{formatQty(item.quantity)} ×</span> {itemDisplayName(item)}
                </li>
              ))}
            </ul>
          </section>
        ) : null}

        {order.note ? (
          <p className="rounded-xl bg-saffron/10 px-3 py-2 text-sm">
            <span className="font-semibold">Order note:</span> {order.note}
          </p>
        ) : null}

        {state.rewards ? <div className="mt-4 empty:hidden">{state.rewards}</div> : null}
      </div>

      <div className="shrink-0 border-t bg-background p-3 pb-[max(0.75rem,env(safe-area-inset-bottom))]">
        <Totals totals={totals} paidSoFar={state.paidSoFar ?? null} />
        <div className="mt-3 grid gap-2">
          {state.unsentCount > 0 && order.status !== "cancelled" ? (
            <Button size="lg" variant="brand" className="h-12 text-base" disabled={!state.online || state.sending} onClick={handlers.onSend}>
              {state.sending ? <Loader2 className="animate-spin" aria-hidden /> : <ChefHat aria-hidden />}
              {pending ? "Accept and send to kitchen" : "Send to kitchen"}
              <span className="tabular rounded-full bg-navy/10 px-2 text-sm">{state.unsentCount}</span>
            </Button>
          ) : null}
          {state.readyCount > 0 && !closed ? (
            <Button
              size="lg"
              className="h-12 bg-emerald-600 text-base text-white hover:bg-emerald-700"
              disabled={!state.online || state.busy}
              onClick={state.handOver ? handlers.onHandOver : handlers.onServeReady}
            >
              <HandPlatter aria-hidden />
              {state.handOver ? "Hand over" : `Serve ${state.readyCount} ready`}
            </Button>
          ) : null}
          {state.readyCount > 0 && order.status === "settled" ? (
            <Button size="lg" className="h-12 bg-emerald-600 text-base text-white hover:bg-emerald-700" disabled={!state.online || state.busy} onClick={handlers.onHandOver}>
              <HandPlatter aria-hidden />
              Hand over
            </Button>
          ) : null}
          {(order.status === "open" || order.status === "billed") && totals.itemCount > 0 ? (
            <div className={cn("grid gap-2", state.canSettle ? "grid-cols-2" : "grid-cols-1")}>
              <Button size="lg" variant="outline" className="h-12" disabled={!state.online} onClick={handlers.onPrintCheck}>
                <Printer aria-hidden />
                Print check
              </Button>
              {state.canSettle ? (
                <Button size="lg" className="h-12 text-base" disabled={state.busy} onClick={handlers.onPay}>
                  <ReceiptText aria-hidden />
                  Pay
                </Button>
              ) : null}
            </div>
          ) : null}
        </div>
      </div>
    </div>
  );
}

function Totals({ totals, paidSoFar }: { totals: OrderTotals; paidSoFar: PaidSoFar | null }) {
  const bill = totals.bill;
  if (paidSoFar) {
    const n = paidSoFar.paidBillNos;
    return (
      <div className="text-sm">
        <p className="text-xs text-muted-foreground">
          {n.length === 1 ? `Bill ${n[0]} is paid` : `Bills ${n.slice(0, -1).join(", ")} and ${n[n.length - 1]} are paid`}: {n.length === 1 ? "its" : "their"} dishes are marked Paid.
        </p>
        <div className="flex items-baseline justify-between pt-0.5">
          <span className="font-semibold">Still to pay</span>
          <span className="tabular text-xl font-bold">{formatPrice(paidSoFar.stillToPayPaise)}</span>
        </div>
      </div>
    );
  }
  if (!bill) {
    return (
      <div className="flex items-baseline justify-between">
        <span className="text-sm font-semibold">Total</span>
        <span className="tabular text-xl font-bold">{formatPrice(totals.totalPaise)}</span>
      </div>
    );
  }
  // Rows that add up to the total (lib/settle/breakdown, as on the check): GST inside menu prices
  // is shown as "Includes GST"; only GST added on top (the service charge, tax-exclusive prices) is a row.
  const b = billBreakdown(bill);
  const rows: Array<{ label: string; value: string; muted?: boolean }> = [];
  if (b.discountPaise > 0 || b.serviceChargePaise > 0 || b.taxAddedPaise > 0 || b.chargesPaise > 0) rows.push({ label: "Items", value: formatPrice(b.itemsPaise) });
  if (b.compCount > 0) {
    rows.push({ label: `${b.compCount} free ${b.compCount === 1 ? "dish" : "dishes"}`, value: formatPrice(b.compValuePaise), muted: true });
  }
  if (b.discountPaise > 0) rows.push({ label: "Discount", value: `− ${formatPrice(b.discountPaise)}` });
  if (b.serviceChargePaise > 0) rows.push({ label: "Service charge", value: formatPrice(b.serviceChargePaise) });
  if (b.chargesPaise > 0) rows.push({ label: "Packing / delivery", value: formatPrice(b.chargesPaise) });
  if (b.taxAddedPaise > 0) rows.push({ label: "GST", value: formatPrice(b.taxAddedPaise) });
  if (b.roundOffPaise !== 0) {
    rows.push({ label: "Round off", value: `${b.roundOffPaise > 0 ? "+" : "−"} ${formatPrice(Math.abs(b.roundOffPaise))}`, muted: true });
  }

  return (
    <div className="text-sm">
      <dl className="grid gap-0.5">
        {rows.map((r) => (
          <div key={r.label} className={cn("flex items-baseline justify-between gap-2", r.muted && "text-muted-foreground")}>
            <dt>{r.label}</dt>
            <dd className="tabular">{r.value}</dd>
          </div>
        ))}
        <div className="flex items-baseline justify-between gap-2 pt-0.5">
          <dt className="font-semibold">Total</dt>
          <dd className="tabular text-xl font-bold">{formatPrice(totals.totalPaise)}</dd>
        </div>
      </dl>
      {b.taxIncludedPaise > 0 ? (
        <p className="tabular text-right text-xs text-muted-foreground">Includes GST of {formatPrice(b.taxIncludedPaise)}</p>
      ) : null}
      {b.operatorTaxedPaise > 0 ? <p className="text-right text-xs text-muted-foreground">No GST on the food: the app pays it (section 9(5)).</p> : null}
    </div>
  );
}

/** "Happy hour −25% · was ₹280": the price a happy hour set on this line (locked when its KOT goes). */
function OfferNote({ item }: { item: OrderItemRow }) {
  const label = lineOfferLabel(item);
  if (!label || !item.list_price_paise) return null;
  return (
    <p className="text-xs font-medium text-emerald-700">
      {label} · was <span className="line-through">{formatPrice(item.list_price_paise)}</span>
    </p>
  );
}

function UnsentLine({
  item,
  fromGuest,
  quantity,
  food,
  editable,
  handlers,
}: {
  item: OrderItemRow;
  fromGuest: boolean;
  quantity: number;
  food: FoodType | null;
  editable: boolean;
  handlers: PanelHandlers;
}) {
  const name = itemDisplayName(item);
  const mods = modifierText(item);
  const minusRemoves = quantity <= 1;
  return (
    <li className="rounded-xl border bg-background p-2.5">
      <div className="flex items-start gap-2">
        <VegMark type={food} className="mt-1" />
        <div className="min-w-0 flex-1">
          <p className="leading-snug font-medium [overflow-wrap:anywhere]">{name}</p>
          {fromGuest ? (
            <p className="mt-0.5 inline-flex rounded bg-saffron px-1.5 py-px text-[11px] font-bold text-navy">From guest</p>
          ) : null}
          {mods ? <p className="text-xs text-muted-foreground">+ {mods}</p> : null}
          {item.note ? <p className="text-xs font-medium text-[#b85f00]">Note: {item.note}</p> : null}
          <OfferNote item={item} />
        </div>
        <p className="tabular shrink-0 text-sm font-semibold">{formatPrice(lineValue(item, quantity))}</p>
      </div>
      <div className="mt-2 flex items-center gap-1.5">
        <button
          type="button"
          disabled={!editable}
          aria-label={minusRemoves ? `Remove ${name}` : `One less ${name}`}
          onClick={() => (minusRemoves ? handlers.onRemove(item) : handlers.onStep(item, -1))}
          className="flex size-11 shrink-0 items-center justify-center rounded-xl border bg-background outline-none hover:bg-muted focus-visible:ring-3 focus-visible:ring-ring/50 disabled:opacity-40"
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
          className="flex size-11 shrink-0 items-center justify-center rounded-xl border bg-background outline-none hover:bg-muted focus-visible:ring-3 focus-visible:ring-ring/50 disabled:opacity-40"
        >
          <Plus className="size-5" aria-hidden />
        </button>
        <Button type="button" variant="ghost" className="ml-auto h-11 px-2.5" disabled={!editable} onClick={() => handlers.onNote(item)}>
          <StickyNote aria-hidden />
          {item.note ? "Edit note" : "Note"}
        </Button>
        {!minusRemoves ? (
          <Button type="button" variant="ghost" size="icon" className="size-11" aria-label={`Remove ${name}`} disabled={!editable} onClick={() => handlers.onRemove(item)}>
            <Trash2 className="text-muted-foreground" aria-hidden />
          </Button>
        ) : null}
      </div>
    </li>
  );
}

function SentLine({
  item,
  food,
  actions,
  canServe,
  paidBill = null,
  handlers,
}: {
  item: OrderItemRow;
  food: FoodType | null;
  actions: boolean;
  canServe: boolean;
  /** The line is on a bill that is already paid (a split table): its number. */
  paidBill?: number | null;
  handlers: PanelHandlers;
}) {
  const voided = item.status === "void";
  const mods = modifierText(item);
  const status = ITEM_STATUS[item.status];
  const hasMenu = actions || canServe;
  return (
    <li className="flex items-start gap-2 px-3 py-2.5">
      <VegMark type={food} className="mt-1" />
      <div className="min-w-0 flex-1">
        <p className={cn("leading-snug [overflow-wrap:anywhere]", voided && "text-muted-foreground line-through")}>
          <span className="tabular font-semibold">{formatQty(item.quantity)} ×</span> {itemDisplayName(item)}
        </p>
        {mods ? <p className="text-xs text-muted-foreground">+ {mods}</p> : null}
        {item.note ? <p className="text-xs font-medium text-[#b85f00]">Note: {item.note}</p> : null}
        {item.is_comp ? <p className="text-xs font-medium text-emerald-700">Free{item.comp_reason ? `: ${item.comp_reason}` : ""}</p> : null}
        {!voided ? <OfferNote item={item} /> : null}
        {voided && item.void_reason && !isOrderLevelVoid(item) ? <p className="text-xs text-red-700">Cancelled: {item.void_reason}</p> : null}
        {voided && !item.served_at && item.void_seen_at !== undefined ? (
          <p className="text-xs text-muted-foreground">{item.void_seen_at ? "The kitchen has seen it" : "Shown as cancelled in the kitchen until they tap Seen"}</p>
        ) : null}
      </div>
      <div className="flex shrink-0 flex-col items-end gap-1">
        <StatusBadge label={status.label} tone={status.tone} />
        <span className={cn("tabular text-xs", item.is_comp || voided ? "text-muted-foreground" : "")}>
          {voided ? "" : item.is_comp ? "Free" : formatPrice(lineValue(item))}
        </span>
        {paidBill !== null && !voided ? <span className="rounded bg-emerald-100 px-1 text-[10px] font-semibold text-emerald-800">Paid · Bill {paidBill}</span> : null}
      </div>
      {hasMenu ? (
        <DropdownMenu modal={false}>
          <DropdownMenuTrigger asChild>
            <Button variant="ghost" size="icon" className="-mr-2 size-10 shrink-0" aria-label={`More for ${itemDisplayName(item)}`}>
              <MoreVertical aria-hidden />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="min-w-52">
            {canServe ? (
              <DropdownMenuItem className="min-h-11" onSelect={() => handlers.onServe(item)}>
                <HandPlatter aria-hidden />
                Mark served
              </DropdownMenuItem>
            ) : null}
            {actions ? (
              <>
                {canServe ? <DropdownMenuSeparator /> : null}
                {item.is_comp ? (
                  <DropdownMenuItem className="min-h-11" onSelect={() => handlers.onUncomp(item)}>
                    <Undo2 aria-hidden />
                    Charge for it again
                  </DropdownMenuItem>
                ) : (
                  <DropdownMenuItem className="min-h-11" onSelect={() => handlers.onComp(item)}>
                    <Gift aria-hidden />
                    Give it free
                  </DropdownMenuItem>
                )}
                <DropdownMenuItem variant="destructive" className="min-h-11" onSelect={() => handlers.onVoid(item)}>
                  <XCircle aria-hidden />
                  Cancel this dish
                </DropdownMenuItem>
              </>
            ) : null}
          </DropdownMenuContent>
        </DropdownMenu>
      ) : null}
    </li>
  );
}
