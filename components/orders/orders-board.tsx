"use client";

import Link from "next/link";
import { useRef, useState } from "react";
import {
  BellRing,
  ChefHat,
  Clock,
  HandPlatter,
  LayoutGrid,
  Loader2,
  NotebookPen,
  Phone,
  Plus,
  ReceiptText,
  ShoppingBag,
  Users,
} from "lucide-react";
import { EmptyState } from "@/components/shared/empty-state";
import { StatusBadge } from "@/components/shared/status-badge";
import { VegMark } from "@/components/restaurant/veg-mark";
import { Button } from "@/components/ui/button";
import { formatMobile } from "@/lib/gst";
import { formatQty } from "@/lib/money";
import {
  busyCount,
  canHandOver,
  canPay,
  groupTablesByArea,
  kitchenState,
  splitBoard,
  tableState,
  tablesSection,
  type TableStateKey,
} from "@/lib/orders/board";
import { formatPrice } from "@/lib/orders/picker";
import type { BoardItem } from "@/lib/orders/types";
import { formatClock, formatElapsed, isLate, minutesSince } from "@/lib/orders/time";
import { newClientUuid } from "@/lib/pos/uuid";
import { acceptOrderAction, handOverOrderAction, openOrderAction, rejectOrderAction, sendKotAction } from "@/lib/restaurant/actions";
import { CHANNEL, ORDER_STATUS, ORDER_TYPE, itemDisplayName, orderTitle } from "@/lib/restaurant/labels";
import type { ActiveOrder, FloorPlan, FloorTable, ServiceMode } from "@/lib/restaurant/types";
import { useAppRouter } from "@/lib/use-app-router";
import { cn } from "@/lib/utils";
import { OfflineBanner } from "./offline-banner";
import { OpenTableDialog } from "./open-table-dialog";
import { closePrintWindow, kotPrintUrl, openBlankPrintWindow, showInPrintWindow } from "./print-window";
import { REASONS, ReasonDialog } from "./reason-dialog";
import { useNow, useOnline } from "./use-live";
import { useNewOrderAlert } from "./use-new-order-alert";
import { useOrderAction } from "./use-order-action";

export interface BoardOutlet {
  id: string;
  name: string;
  service_mode: ServiceMode;
  kot_print_enabled: boolean;
  kds_alert_minutes: number;
}

export interface BoardPermissions {
  /** sales.create: Pay buttons. */
  settle: boolean;
  /** tables.manage: link to set tables up. */
  manageTables: boolean;
}

/**
 * The orders board: QR / online orders waiting to be accepted, counter and
 * takeaway tokens, and the floor plan. The layout keeps it live (every change
 * at the outlet refreshes it).
 */
export function OrdersBoard({
  outlet,
  orders,
  floor,
  waitingItems,
  guestUnsent = {},
  can,
  reserved = {},
  top,
  extraActions,
  offline,
}: {
  outlet: BoardOutlet;
  orders: ActiveOrder[];
  floor: FloorPlan;
  waitingItems: Record<string, BoardItem[]>;
  /** Order id → dishes guests added from the table QR that are not sent to the kitchen yet. */
  guestUnsent?: Record<string, number>;
  can: BoardPermissions;
  /** Table id → "Reserved 8:00 pm" (bookings, lib/advances). Shown on free tables. */
  reserved?: Record<string, string>;
  /** Shown under the buttons (today's bookings, components/advances/bookings-strip). */
  top?: React.ReactNode;
  /** Swiggy / Zomato buttons and the delivery board link (components/channels). */
  extraActions?: React.ReactNode;
  /** Café offline strip (components/cafe/offline): replaces the plain offline notice. */
  offline?: React.ReactNode;
}) {
  const router = useAppRouter();
  const online = useOnline();
  const now = useNow();
  const { run, pending } = useOrderAction();
  const [tableToOpen, setTableToOpen] = useState<FloorTable | null>(null);
  const counterRequest = useRef<string | null>(null);

  const sections = splitBoard(orders);
  const tablesMode = tablesSection(outlet.service_mode, floor.tables.length);
  useNewOrderAlert(sections.waiting.map((o) => ({ id: o.id, label: `${orderTitle(o)} (${CHANNEL[o.channel].label})` })));
  const counterFirst = outlet.service_mode === "counter";

  function newCounterOrder() {
    if (!online || pending) return;
    // Kept until it succeeds: a retry after a lost reply opens the same order.
    counterRequest.current ??= newClientUuid();
    run(
      () =>
        openOrderAction({
          client_uuid: counterRequest.current,
          outlet_id: outlet.id,
          order_type: "takeaway",
          channel: "counter",
        }),
      {
        onSuccess: (order) => {
          counterRequest.current = null;
          router.push(`/app/orders/${order.id}`);
        },
      },
    );
  }

  const tokens = (
    <TokensSection
      orders={sections.tokens}
      now={now}
      online={online}
      kotPrint={outlet.kot_print_enabled}
      canSettle={can.settle}
    />
  );
  const tables =
    tablesMode === "hidden" ? null : (
      <TablesSection
        floor={floor}
        now={now}
        setup={tablesMode === "setup"}
        canManage={can.manageTables}
        guestUnsent={guestUnsent}
        reserved={reserved}
        onFreeTable={setTableToOpen}
      />
    );

  return (
    <div className="mx-auto w-full max-w-7xl p-3 pb-10 sm:p-4">
      {offline ?? <OfflineBanner online={online} className="mb-3" />}

      <div className="flex flex-wrap items-center gap-2">
        <Button size="lg" variant="brand" className="h-14 flex-1 rounded-xl text-base sm:flex-none sm:px-6" disabled={!online || pending} onClick={newCounterOrder}>
          {pending ? <Loader2 className="animate-spin" aria-hidden /> : <Plus aria-hidden />}
          New counter order
        </Button>
        <Button asChild size="lg" variant="outline" className="h-14 flex-1 rounded-xl text-base sm:flex-none sm:px-6">
          <Link href="/app/orders/new?type=delivery">
            <Phone aria-hidden />
            Phone / delivery order
          </Link>
        </Button>
        <Link
          href="/app/orders/new"
          className="inline-flex h-11 items-center gap-1.5 rounded-lg px-3 text-sm font-medium text-muted-foreground outline-none hover:bg-muted hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50"
        >
          <NotebookPen className="size-4" aria-hidden />
          Order with details
        </Link>
        {extraActions}
      </div>

      {top}

      {sections.waiting.length > 0 ? (
        <WaitingSection
          orders={sections.waiting}
          items={waitingItems}
          now={now}
          online={online}
          kotPrint={outlet.kot_print_enabled}
          alertMinutes={outlet.kds_alert_minutes}
        />
      ) : null}

      <div className={cn("mt-5 grid gap-6", tables && "lg:grid-cols-[minmax(0,3fr)_minmax(340px,2fr)]")}>
        {tables && !counterFirst ? (
          <>
            {tables}
            {tokens}
          </>
        ) : (
          <>
            {tokens}
            {tables}
          </>
        )}
      </div>

      <OpenTableDialog
        table={tableToOpen}
        outletId={outlet.id}
        disabled={!online}
        onOpenChange={(open) => !open && setTableToOpen(null)}
      />
    </div>
  );
}

// ── Waiting for you ──────────────────────────────────────────────────────────

function WaitingSection({
  orders,
  items,
  now,
  online,
  kotPrint,
  alertMinutes,
}: {
  orders: ActiveOrder[];
  items: Record<string, BoardItem[]>;
  now: number;
  online: boolean;
  kotPrint: boolean;
  alertMinutes: number;
}) {
  return (
    <section aria-labelledby="waiting-heading" className="mt-5">
      <h2 id="waiting-heading" className="mb-2 flex items-center gap-2 text-base font-semibold">
        <BellRing className="size-5 text-[#b85f00]" aria-hidden />
        Waiting for you
        <span className="tabular rounded-full bg-saffron px-2 py-0.5 text-xs font-bold text-navy">{orders.length}</span>
      </h2>
      <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
        {orders.map((o) => (
          <WaitingCard key={o.id} order={o} items={items[o.id] ?? []} now={now} online={online} kotPrint={kotPrint} alertMinutes={alertMinutes} />
        ))}
      </div>
    </section>
  );
}

function WaitingCard({
  order,
  items,
  now,
  online,
  kotPrint,
  alertMinutes,
}: {
  order: ActiveOrder;
  items: BoardItem[];
  now: number;
  online: boolean;
  kotPrint: boolean;
  alertMinutes: number;
}) {
  const router = useAppRouter();
  const accept = useOrderAction();
  const reject = useOrderAction();
  const [rejecting, setRejecting] = useState(false);
  const minutes = minutesSince(order.created_at, now);
  const busy = accept.pending || reject.pending;
  const where = order.table_name ? orderTitle(order) : ORDER_TYPE[order.order_type].label;

  function acceptAndSend() {
    if (!online || busy) return;
    const win = kotPrint ? openBlankPrintWindow() : null;
    accept.run(() => sendKotAction({ order_id: order.id }), {
      success: (kot) => `Order #${order.order_no} accepted. KOT #${kot.kot_no} sent to the kitchen`,
      onSuccess: (kot) => {
        if (kotPrint) showInPrintWindow(win, kotPrintUrl(order.id, kot.kot_id), (url) => router.push(url));
      },
      onError: () => closePrintWindow(win),
    });
  }

  function acceptOnly() {
    if (!online || busy) return;
    accept.run(() => acceptOrderAction({ order_id: order.id }), {
      success: `Order #${order.order_no} accepted`,
      onSuccess: () => router.push(`/app/orders/${order.id}`),
    });
  }

  return (
    <article className="flex flex-col rounded-xl border-2 border-amber-300 bg-amber-50/70 p-3 dark:bg-amber-950/20">
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <p className="flex flex-wrap items-center gap-1.5">
            <StatusBadge label={CHANNEL[order.channel].label} tone={CHANNEL[order.channel].tone} />
            <span className="text-lg font-bold">{where}</span>
            <span className="tabular text-sm text-muted-foreground">#{order.order_no}</span>
          </p>
          {order.customer_name || order.customer_phone ? (
            <p className="mt-1 flex min-w-0 flex-wrap items-center gap-x-3 text-sm">
              {order.customer_name ? <span className="min-w-0 truncate font-medium">{order.customer_name}</span> : null}
              {order.customer_phone ? (
                // Call the guest before accepting (online takeaway orders always come with a number).
                <a
                  href={`tel:${order.customer_phone}`}
                  aria-label={`Call ${order.customer_name || "the guest"} on ${formatMobile(order.customer_phone)}`}
                  className="tabular -my-2 inline-flex min-h-11 items-center gap-1 rounded-md font-medium text-primary underline-offset-2 outline-none hover:underline focus-visible:ring-3 focus-visible:ring-ring/50"
                >
                  <Phone className="size-4" aria-hidden />
                  {formatMobile(order.customer_phone)}
                </a>
              ) : null}
            </p>
          ) : null}
        </div>
        <span className={cn("tabular inline-flex shrink-0 items-center gap-1 text-sm", isLate(minutes, alertMinutes) ? "font-semibold text-[#c2410c]" : "text-muted-foreground")}>
          <Clock className="size-4" aria-hidden />
          {formatElapsed(minutes) || formatClock(order.created_at)}
        </span>
      </div>

      {order.payment_claimed_at ? (
        <p className="mt-2 rounded-lg bg-emerald-100 px-2 py-1 text-sm font-medium text-emerald-800">
          Guest says they paid by UPI at {formatClock(order.payment_claimed_at)}. Check your UPI app.
        </p>
      ) : null}

      <ul className="mt-2 grid gap-1 text-sm" aria-label={`Items of order ${order.order_no}`}>
        {items.map((i) => (
          <li key={i.id} className="flex items-start gap-2">
            <VegMark type={i.food_type} className="mt-0.5" />
            <span className="min-w-0 flex-1">
              <span className="tabular font-semibold">{formatQty(i.quantity)} ×</span> {itemDisplayName(i)}
              {i.modifiers.length > 0 ? <span className="block text-xs text-muted-foreground">+ {i.modifiers.join(", ")}</span> : null}
              {i.note ? <span className="block text-xs font-medium text-[#b85f00]">Note: {i.note}</span> : null}
            </span>
          </li>
        ))}
        {items.length === 0 ? <li className="text-muted-foreground">No items</li> : null}
      </ul>
      {order.note ? <p className="mt-2 text-sm font-medium">Note: {order.note}</p> : null}
      <p className="tabular mt-2 text-right text-base font-semibold">{formatPrice(order.total_paise)}</p>

      <div className="mt-3 grid gap-2">
        <Button size="lg" variant="brand" disabled={!online || busy || items.length === 0} onClick={acceptAndSend}>
          {accept.pending ? <Loader2 className="animate-spin" aria-hidden /> : <ChefHat aria-hidden />}
          Accept and send to kitchen
        </Button>
        <div className="grid grid-cols-3 gap-2">
          <Button asChild variant="outline" size="lg" className="px-2">
            <Link href={`/app/orders/${order.id}`}>Open</Link>
          </Button>
          <Button variant="outline" size="lg" className="px-2" disabled={!online || busy} onClick={acceptOnly}>
            Accept
          </Button>
          <Button variant="destructive" size="lg" className="px-2" disabled={!online || busy} onClick={() => setRejecting(true)}>
            Reject
          </Button>
        </div>
      </div>

      <ReasonDialog
        open={rejecting}
        onOpenChange={setRejecting}
        title={`Reject order #${order.order_no}?`}
        description="The guest sees that the order was not accepted. Tell them why."
        confirmLabel="Reject order"
        destructive
        presets={REASONS.reject}
        pending={reject.pending}
        onConfirm={(reason) =>
          reject.run(() => rejectOrderAction({ order_id: order.id, reason }), {
            success: `Order #${order.order_no} rejected`,
            onSuccess: () => setRejecting(false),
          })
        }
      />
    </article>
  );
}

// ── Counter & takeaway ───────────────────────────────────────────────────────

function TokensSection({
  orders,
  now,
  online,
  kotPrint,
  canSettle,
}: {
  orders: ActiveOrder[];
  now: number;
  online: boolean;
  kotPrint: boolean;
  canSettle: boolean;
}) {
  const ready = orders.filter((o) => canHandOver(o)).length;
  return (
    <section aria-labelledby="tokens-heading" className="min-w-0">
      <h2 id="tokens-heading" className="mb-2 flex items-center gap-2 text-base font-semibold">
        <ShoppingBag className="size-5 text-muted-foreground" aria-hidden />
        Counter &amp; takeaway
        {orders.length > 0 ? <span className="tabular text-sm font-normal text-muted-foreground">{orders.length}</span> : null}
        {ready > 0 ? <StatusBadge tone="green" label={`${ready} ready`} /> : null}
      </h2>
      {orders.length === 0 ? (
        // The "New counter order" button is right above: no second one here.
        <p className="rounded-xl border border-dashed bg-card px-4 py-5 text-sm text-muted-foreground">
          No counter orders right now. Each new one gets a token number to call out.
        </p>
      ) : (
        // Cards keep a readable width whatever the column is: the count per row follows the space.
        <div className="grid grid-cols-[repeat(auto-fill,minmax(16rem,1fr))] gap-3">
          {orders.map((o) => (
            <TokenCard key={o.id} order={o} now={now} online={online} kotPrint={kotPrint} canSettle={canSettle} />
          ))}
        </div>
      )}
    </section>
  );
}

function TokenCard({
  order,
  now,
  online,
  kotPrint,
  canSettle,
}: {
  order: ActiveOrder;
  now: number;
  online: boolean;
  kotPrint: boolean;
  canSettle: boolean;
}) {
  const router = useAppRouter();
  const handOver = useOrderAction();
  const send = useOrderAction();
  const kitchen = kitchenState(order);
  const ready = canHandOver(order);
  const pay = canSettle && canPay(order);
  const minutes = minutesSince(order.created_at, now);
  const paid = order.status === "settled";
  const who = [order.customer_name, order.customer_phone ? formatMobile(order.customer_phone) : null].filter(Boolean).join(" · ");

  return (
    <article
      className={cn(
        "flex flex-col rounded-xl border bg-card p-3 shadow-xs",
        ready && "border-2 border-emerald-400 bg-emerald-50 dark:bg-emerald-950/20",
      )}
    >
      <Link
        href={`/app/orders/${order.id}`}
        className="-m-1 block rounded-lg p-1 outline-none focus-visible:ring-3 focus-visible:ring-ring/50"
        aria-label={`Open ${orderTitle(order)}`}
      >
        <div className="flex items-start justify-between gap-2">
          <div>
            <p className="text-[11px] font-semibold tracking-wide text-muted-foreground uppercase">{order.order_type === "delivery" ? "Delivery" : "Token"}</p>
            <p className="tabular text-4xl leading-none font-bold">{order.order_no}</p>
          </div>
          <div className="flex flex-col items-end gap-1">
            <StatusBadge label={ORDER_TYPE[order.order_type].label} tone={ORDER_TYPE[order.order_type].tone} />
            <span className="tabular text-xs text-muted-foreground">{formatElapsed(minutes)}</span>
          </div>
        </div>
        <p className="mt-2 truncate text-sm">
          {who || (order.order_type === "dine_in" ? "Eating here" : "Walk-in guest")}
          <span className="text-muted-foreground">
            {" · "}
            {order.item_count} {order.item_count === 1 ? "item" : "items"}
            {order.item_count > 0 ? ` · ${formatPrice(order.total_paise)}` : ""}
          </span>
        </p>
      </Link>

      <div className="mt-2 flex flex-wrap items-center gap-1">
        {kitchen.key === "ready" ? (
          <span className="rounded-md bg-emerald-600 px-2 py-0.5 text-sm font-bold tracking-wide text-white">READY</span>
        ) : (
          <StatusBadge label={kitchen.label} tone={kitchen.tone} />
        )}
        {kitchen.unsent > 0 && kitchen.key !== "not_sent" ? <StatusBadge tone="red" label={`${kitchen.unsent} not sent`} /> : null}
        {paid ? <StatusBadge label="Paid" tone="green" /> : null}
        {order.status === "billed" ? <StatusBadge label={ORDER_STATUS.billed.label} tone={ORDER_STATUS.billed.tone} /> : null}
        {order.payment_claimed_at && !paid ? <StatusBadge tone="amber" label="Guest says paid" /> : null}
      </div>

      <div className="mt-3 grid gap-2">
        {kitchen.unsent > 0 ? (
          <Button
            size="lg"
            variant="brand"
            disabled={!online || send.pending}
            onClick={() => {
              const win = kotPrint ? openBlankPrintWindow() : null;
              send.run(() => sendKotAction({ order_id: order.id }), {
                success: (kot) => `KOT #${kot.kot_no} sent for ${orderTitle(order)}`,
                onSuccess: (kot) => {
                  if (kotPrint) showInPrintWindow(win, kotPrintUrl(order.id, kot.kot_id), (url) => router.push(url));
                },
                onError: () => closePrintWindow(win),
              });
            }}
          >
            {send.pending ? <Loader2 className="animate-spin" aria-hidden /> : <ChefHat aria-hidden />}
            Send to kitchen ({kitchen.unsent})
          </Button>
        ) : null}
        {ready ? (
          <Button
            size="lg"
            className="bg-emerald-600 text-white hover:bg-emerald-700"
            disabled={!online || handOver.pending}
            onClick={() =>
              handOver.run(() => handOverOrderAction({ order_id: order.id }), { success: `${orderTitle(order)} handed over` })
            }
          >
            {handOver.pending ? <Loader2 className="animate-spin" aria-hidden /> : <HandPlatter aria-hidden />}
            Hand over
          </Button>
        ) : null}
        <div className={cn("grid gap-2", pay ? "grid-cols-2" : "grid-cols-1")}>
          <Button asChild variant="outline" size="lg">
            <Link href={`/app/orders/${order.id}`}>Open</Link>
          </Button>
          {pay ? (
            <Button asChild variant="brand" size="lg">
              <Link href={`/app/orders/${order.id}/settle`}>
                <ReceiptText aria-hidden />
                Pay
              </Link>
            </Button>
          ) : null}
        </div>
      </div>
    </article>
  );
}

// ── Tables ───────────────────────────────────────────────────────────────────

const TABLE_LOOK: Record<Exclude<TableStateKey, "free">, { tile: string; label: string; text: string }> = {
  open: { tile: "border-sky-300 bg-sky-50 dark:bg-sky-950/20", label: "Running", text: "text-sky-800" },
  ready: { tile: "border-emerald-400 bg-emerald-50 dark:bg-emerald-950/20", label: "Food ready", text: "text-emerald-800" },
  billed: { tile: "border-indigo-400 bg-indigo-50 dark:bg-indigo-950/20", label: "Check printed", text: "text-indigo-800" },
  waiting: { tile: "border-amber-400 bg-amber-50 dark:bg-amber-950/20", label: "Waiting to accept", text: "text-amber-800" },
  claimed: { tile: "border-emerald-500 bg-emerald-50 dark:bg-emerald-950/20", label: "Guest says paid", text: "text-emerald-800" },
};

function TablesSection({
  floor,
  now,
  setup,
  canManage,
  guestUnsent,
  reserved,
  onFreeTable,
}: {
  floor: FloorPlan;
  now: number;
  setup: boolean;
  canManage: boolean;
  guestUnsent: Record<string, number>;
  reserved: Record<string, string>;
  onFreeTable: (table: FloorTable) => void;
}) {
  const groups = groupTablesByArea(floor);
  const { busy, total } = busyCount(floor.tables);

  return (
    <section aria-labelledby="tables-heading" className="min-w-0">
      <h2 id="tables-heading" className="mb-2 flex items-center gap-2 text-base font-semibold">
        <LayoutGrid className="size-5 text-muted-foreground" aria-hidden />
        Tables
        {total > 0 ? (
          <span className="tabular text-sm font-normal text-muted-foreground">
            {busy} of {total} busy
          </span>
        ) : null}
      </h2>
      {setup ? (
        <EmptyState
          icon={LayoutGrid}
          title="No tables set up yet"
          description={
            canManage
              ? "Add your tables (and areas like Inside or Terrace) to take table orders and print table QR codes."
              : "Ask the owner or a manager to add the tables in Tables & QR."
          }
          action={
            canManage ? (
              <Button asChild size="lg">
                <Link href="/app/tables">Set up tables</Link>
              </Button>
            ) : null
          }
          className="bg-card"
        />
      ) : (
        <div className="grid gap-4">
          {groups.map((g) => (
            <div key={g.id ?? "loose"}>
              {groups.length > 1 || g.id !== null ? (
                <h3 className="mb-1.5 text-xs font-semibold tracking-wide text-muted-foreground uppercase">{g.name}</h3>
              ) : null}
              {/* Tiles keep a readable width (the section can be a narrow side column): the count per row follows the space. */}
              <div className="grid grid-cols-[repeat(auto-fill,minmax(7.5rem,1fr))] gap-2">
                {g.tables.map((t) => (
                  <TableTile key={t.id} table={t} now={now} fromGuest={t.order ? (guestUnsent[t.order.id] ?? 0) : 0} reserved={reserved[t.id]} onFree={onFreeTable} />
                ))}
              </div>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}

function TableTile({
  table,
  now,
  fromGuest,
  reserved,
  onFree,
}: {
  table: FloorTable;
  now: number;
  /** Dishes the guest added from the table QR, waiting for staff to send them. */
  fromGuest: number;
  /** "Reserved 8:00 pm" when a booking holds this table soon. */
  reserved?: string;
  onFree: (table: FloorTable) => void;
}) {
  const state = tableState(table);
  const order = table.order;

  if (state === "free" || !order) {
    return (
      <button
        type="button"
        onClick={() => onFree(table)}
        disabled={!table.is_active}
        className="flex min-h-24 flex-col rounded-xl border-2 border-dashed bg-background p-3 text-left outline-none transition-colors hover:border-navy/40 hover:bg-muted/50 focus-visible:ring-3 focus-visible:ring-ring/50 active:scale-[0.98] disabled:opacity-50 motion-reduce:active:scale-100"
      >
        <span className="text-lg leading-tight font-bold [overflow-wrap:anywhere]">{table.name}</span>
        {reserved ? <span className="mt-1 w-fit rounded bg-sky-100 px-1.5 py-px text-[11px] font-bold text-sky-800">{reserved}</span> : null}
        <span className="mt-auto flex items-center gap-1 text-xs text-muted-foreground">
          <Users className="size-3.5" aria-hidden />
          {table.seats} · Free
        </span>
      </button>
    );
  }

  const look = TABLE_LOOK[state];
  const minutes = minutesSince(order.opened_at, now);
  return (
    <Link
      href={`/app/orders/${order.id}`}
      className={cn(
        "flex min-h-24 flex-col rounded-xl border-2 p-3 outline-none transition-transform focus-visible:ring-3 focus-visible:ring-ring/50 active:scale-[0.98] motion-reduce:active:scale-100",
        look.tile,
      )}
    >
      <span className="flex items-start justify-between gap-1">
        <span className="text-lg leading-tight font-bold [overflow-wrap:anywhere]">{table.name}</span>
        <span className="tabular shrink-0 text-xs text-muted-foreground">{formatElapsed(minutes)}</span>
      </span>
      <span className="tabular text-xs text-muted-foreground">
        #{order.order_no}
        {order.guests ? ` · ${order.guests} ${order.guests === 1 ? "guest" : "guests"}` : ""}
      </span>
      {fromGuest > 0 && state !== "waiting" ? (
        <span className="mt-1 w-fit rounded bg-saffron px-1.5 py-px text-[11px] font-bold text-navy">
          From guest<span className="sr-only">: {fromGuest} {fromGuest === 1 ? "dish" : "dishes"} to send</span>
        </span>
      ) : null}
      <span className="tabular mt-auto pt-1 text-base font-semibold">{formatPrice(order.total_paise)}</span>
      <span className={cn("text-[11px] font-semibold", order.unsent_count > 0 && state === "open" ? "text-red-700" : look.text)}>
        {order.unsent_count > 0 && state === "open" ? `${order.unsent_count} not sent` : look.label}
      </span>
    </Link>
  );
}
