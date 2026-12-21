"use client";

import { AlarmClock, Ban, Check, CheckCheck, Copy, Eye, Flame, MessageSquareWarning, PackageCheck, Undo2 } from "lucide-react";
import { VegMark } from "@/components/restaurant/veg-mark";
import {
  bumpItemIds,
  cancelledItemIds,
  formatElapsed,
  guestFirstName,
  splitItemName,
  ticketElapsedMs,
  ticketReadyAt,
  timerTone,
  type KdsCancelledItem,
  type KdsItem,
  type KdsTicket,
  type TimerTone,
} from "@/lib/kitchen/tickets";
import { sharedLabel } from "@/lib/cafe/kds-parts";
import { formatQty } from "@/lib/money";
import { CHANNEL, ORDER_TYPE, orderTitle } from "@/lib/restaurant/labels";
import type { ItemStatus } from "@/lib/restaurant/types";
import { cn } from "@/lib/utils";

/** Header colours by how long the ticket has waited (amber at half the alert time, orange when late). */
const HEADER: Record<TimerTone, string> = {
  ok: "bg-slate-100 text-navy",
  warn: "bg-amber-300 text-navy",
  late: "bg-orange-600 text-white",
};

interface ItemState {
  row: string;
  pill: string;
  label: string;
  next: string;
}

const NEW_ITEM: ItemState = { row: "border-l-sky-500 bg-white", pill: "bg-sky-100 text-sky-800", label: "New", next: "start cooking" };

const ITEM_STATE: Partial<Record<ItemStatus, ItemState>> = {
  sent: NEW_ITEM,
  preparing: { row: "border-l-amber-500 bg-amber-50", pill: "bg-amber-400 text-navy", label: "Cooking", next: "mark it ready" },
  ready: { row: "border-l-emerald-500 bg-emerald-50 text-navy/60", pill: "bg-emerald-600 text-white", label: "Ready", next: "move it back to cooking" },
};

/** "Takeaway", "Delivery", "Table QR", "Online": what kind of order this ticket is for. */
function ticketBadges(ticket: Pick<KdsTicket, "order_type" | "channel" | "table_name">): string[] {
  const badges: string[] = [];
  if (ticket.order_type !== "dine_in") badges.push(ORDER_TYPE[ticket.order_type].label);
  else if (!ticket.table_name) badges.push("Eat here");
  if (ticket.channel === "qr") badges.push("QR");
  else if (ticket.channel === "online" || ticket.channel === "phone") badges.push(CHANNEL[ticket.channel].label);
  return badges;
}

function Badges({ ticket, className }: { ticket: KdsTicket; className?: string }) {
  const badges = ticketBadges(ticket);
  const guest = guestFirstName(ticket.customer_name);
  if (badges.length === 0 && !guest && !ticket.channel_label) return null;
  return (
    <span className={cn("flex flex-wrap items-center gap-1.5", className)}>
      {ticket.channel_label ? (
        <span className="rounded-md bg-saffron px-2 py-0.5 text-xs font-bold tracking-wide text-navy uppercase">{ticket.channel_label}</span>
      ) : null}
      {badges.map((b) => (
        <span key={b} className="rounded-md bg-navy px-2 py-0.5 text-xs font-bold tracking-wide text-white uppercase">
          {b}
        </span>
      ))}
      {guest ? <span className="truncate text-sm font-semibold">{guest}</span> : null}
    </span>
  );
}

function ItemRow({ item, onTap, onCannotMake }: { item: KdsItem; onTap: (item: KdsItem) => void; onCannotMake?: (item: KdsItem) => void }) {
  const state = ITEM_STATE[item.status] ?? NEW_ITEM;
  const { name, size } = splitItemName(item);
  const qty = formatQty(item.quantity);
  const shared = sharedLabel(item);
  const canStrike = !!onCannotMake && (item.status === "sent" || item.status === "preparing");
  return (
    <li className={cn("flex items-stretch", state.row)}>
      <button
        type="button"
        onClick={() => onTap(item)}
        aria-label={`${qty} × ${name}${size ? `, ${size}` : ""}${shared ? `, ${shared}` : ""}. ${state.label}. Tap to ${state.next}.`}
        className={cn(
          "flex min-h-16 min-w-0 flex-1 items-start gap-3 border-l-8 px-3 py-2.5 text-left transition-colors outline-none select-none focus-visible:ring-3 focus-visible:ring-saffron/70 focus-visible:ring-inset active:brightness-95",
          state.row,
        )}
      >
        <span className="tabular min-w-11 text-2xl leading-tight font-black">{qty}×</span>
        <span className="min-w-0 flex-1">
          <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <VegMark type={item.food_type} size="md" />
            <span className={cn("text-xl leading-snug font-bold break-words", item.status === "ready" && "line-through decoration-2")}>{name}</span>
            {size ? (
              <span className="rounded-md bg-navy px-2 py-0.5 text-sm font-extrabold tracking-wide text-white uppercase">{size}</span>
            ) : null}
            {shared ? <span className="rounded-md bg-slate-200 px-2 py-0.5 text-sm font-bold text-navy">{shared}</span> : null}
          </span>
          {item.modifiers.length > 0 ? (
            <span className="mt-0.5 block text-base leading-snug font-semibold text-slate-700">
              {item.modifiers.map((m, i) => (
                <span key={`${m}-${i}`} className="block">
                  + {m}
                </span>
              ))}
            </span>
          ) : null}
          {item.note ? (
            <span className="mt-1.5 flex items-start gap-1.5 rounded-md bg-yellow-300 px-2 py-1 text-base leading-snug font-bold text-yellow-950">
              <MessageSquareWarning className="mt-0.5 size-4 shrink-0" aria-hidden />
              {item.note}
            </span>
          ) : null}
        </span>
        <span className={cn("mt-0.5 inline-flex shrink-0 items-center gap-1 rounded-full px-2.5 py-1 text-xs font-bold uppercase", state.pill)}>
          {item.status === "preparing" ? <Flame className="size-3.5" aria-hidden /> : null}
          {item.status === "ready" ? <Check className="size-3.5" aria-hidden /> : null}
          {state.label}
        </span>
      </button>
      {canStrike ? (
        <button
          type="button"
          onClick={() => onCannotMake?.(item)}
          aria-label={`Can't make ${name}`}
          title="Can't make this"
          className="flex w-12 shrink-0 items-center justify-center border-l border-slate-200 text-slate-500 outline-none hover:bg-red-50 hover:text-red-700 focus-visible:ring-3 focus-visible:ring-saffron/70 focus-visible:ring-inset"
        >
          <Ban className="size-5" aria-hidden />
        </button>
      ) : null}
    </li>
  );
}

/** A dish cancelled after the kitchen got it: struck through, in red, with the reason, until "Seen". */
function CancelledRow({ item }: { item: KdsCancelledItem }) {
  const { name, size } = splitItemName(item);
  const qty = formatQty(item.quantity);
  return (
    <li className="flex min-h-16 items-start gap-3 border-l-8 border-l-red-600 bg-red-50 px-3 py-2.5 text-red-950">
      <span className="tabular min-w-11 text-2xl leading-tight font-black line-through decoration-2">{qty}×</span>
      <span className="min-w-0 flex-1">
        <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <VegMark type={item.food_type} size="md" />
          <span className="text-xl leading-snug font-bold break-words line-through decoration-2">{name}</span>
          {size ? (
            <span className="rounded-md bg-red-900 px-2 py-0.5 text-sm font-extrabold tracking-wide text-white uppercase line-through">{size}</span>
          ) : null}
        </span>
        {item.modifiers.length > 0 ? (
          <span className="mt-0.5 block text-base leading-snug font-semibold line-through">{item.modifiers.map((m) => `+ ${m}`).join(", ")}</span>
        ) : null}
        {item.reason ? <span className="mt-1 block text-base leading-snug font-bold">{item.reason}</span> : null}
      </span>
      <span className="mt-0.5 inline-flex shrink-0 items-center gap-1 rounded-full bg-red-600 px-2.5 py-1 text-xs font-black text-white uppercase">
        <Ban className="size-3.5" aria-hidden />
        Cancelled
      </span>
    </li>
  );
}

/** One KOT on the board: tap an item to move it along, "All ready" to finish the ticket. */
export function TicketCard({
  ticket,
  now,
  alertMinutes,
  fresh,
  onItemTap,
  onBump,
  onSeen,
  onCannotMake,
}: {
  ticket: KdsTicket;
  now: number;
  alertMinutes: number;
  /** Arrived in the last few seconds: highlighted so the eye finds it. */
  fresh: boolean;
  onItemTap: (item: KdsItem) => void;
  onBump: (ticket: KdsTicket) => void;
  /** The cook saw the cancelled dishes of this ticket. */
  onSeen?: (ticket: KdsTicket) => void;
  /** The kitchen cannot make a dish (out of stock …): the waiter is told. */
  onCannotMake?: (item: KdsItem) => void;
}) {
  const elapsed = ticketElapsedMs(ticket, now);
  const tone = timerTone(elapsed, alertMinutes);
  const toBump = bumpItemIds(ticket).length;
  const title = orderTitle(ticket);
  const cancelled = ticket.cancelled ?? [];
  const cancelCount = cancelledItemIds(ticket).length;

  return (
    <article
      aria-label={`${title}, KOT ${ticket.kot_no}`}
      className={cn(
        "flex flex-col overflow-hidden rounded-xl bg-white text-navy shadow-lg shadow-black/30",
        tone === "late" && "ring-4 ring-orange-500",
        fresh && "ring-4 ring-saffron",
        cancelCount > 0 && "ring-4 ring-red-500",
      )}
    >
      <header className={cn("px-3 py-2.5", HEADER[tone])}>
        <div className="flex items-start justify-between gap-2">
          <h2 className="min-w-0 truncate text-2xl leading-tight font-black">{title}</h2>
          <span className="flex shrink-0 items-center gap-1.5">
            {tone === "late" ? <AlarmClock className="size-5" aria-hidden /> : null}
            <span className="tabular text-2xl leading-tight font-black" aria-label={`Waiting ${formatElapsed(elapsed)}`}>
              {formatElapsed(elapsed)}
            </span>
          </span>
        </div>
        <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-sm font-semibold">
          {fresh ? <span className="rounded bg-saffron px-1.5 text-xs leading-5 font-black text-navy uppercase">New</span> : null}
          <span>KOT {ticket.kot_no}</span>
          {ticket.offline_label ? (
            <span className="rounded bg-navy px-1.5 text-xs leading-5 font-black text-white uppercase" title="Taken with no internet and printed on that tablet">
              Offline {ticket.offline_label}
            </span>
          ) : null}
          {ticket.bill_number && !ticket.offline_label ? (
            <span className="rounded bg-slate-200 px-1.5 text-xs leading-5 font-bold text-navy" title="Sent from the billing screen with this bill">
              Bill {ticket.bill_number}
            </span>
          ) : null}
          {ticket.table_name ? <span className="opacity-80">#{ticket.order_no}</span> : null}
          {tone === "late" ? <span className="font-black uppercase">Late</span> : null}
          <Badges ticket={ticket} />
        </div>
      </header>

      {ticket.order_cancelled ? (
        <p className="flex items-center gap-1.5 border-b bg-red-600 px-3 py-2 text-lg leading-snug font-black text-white uppercase">
          <Ban className="size-5 shrink-0" aria-hidden />
          Order cancelled: stop
        </p>
      ) : null}

      {ticket.duplicate_note ? (
        <p role="alert" className="flex items-start gap-1.5 border-b bg-red-100 px-3 py-2 text-base leading-snug font-bold text-red-900">
          <Copy className="mt-0.5 size-4 shrink-0" aria-hidden />
          {ticket.duplicate_note}
        </p>
      ) : null}

      {ticket.order_note ? (
        <p className="flex items-start gap-1.5 border-b bg-yellow-300 px-3 py-2 text-base leading-snug font-bold text-yellow-950">
          <MessageSquareWarning className="mt-0.5 size-4 shrink-0" aria-hidden />
          {ticket.order_note}
        </p>
      ) : null}

      <ul className="divide-y divide-slate-200">
        {cancelled.map((item) => (
          <CancelledRow key={item.id} item={item} />
        ))}
        {ticket.items.map((item) => (
          <ItemRow key={item.id} item={item} onTap={onItemTap} onCannotMake={onCannotMake} />
        ))}
      </ul>

      {cancelCount > 0 && onSeen ? (
        <div className="border-t border-slate-200 p-2">
          <button
            type="button"
            onClick={() => onSeen(ticket)}
            className="inline-flex h-14 w-full items-center justify-center gap-2 rounded-lg bg-red-600 text-lg font-bold text-white outline-none hover:bg-red-700 focus-visible:ring-3 focus-visible:ring-saffron/70 active:translate-y-px"
          >
            <Eye className="size-6" aria-hidden />
            Seen, not making {cancelCount === 1 ? "it" : "them"}
          </button>
        </div>
      ) : null}

      {toBump > 0 ? (
        <div className="mt-auto border-t border-slate-200 p-2">
          <button
            type="button"
            onClick={() => onBump(ticket)}
            className="inline-flex h-14 w-full items-center justify-center gap-2 rounded-lg bg-emerald-600 text-lg font-bold text-white outline-none hover:bg-emerald-700 focus-visible:ring-3 focus-visible:ring-saffron/70 active:translate-y-px"
          >
            <CheckCheck className="size-6" aria-hidden />
            All ready
          </button>
        </div>
      ) : null}
    </article>
  );
}

/** A finished ticket in the Ready tray: recall it, or clear it once the food has gone out. */
export function ReadyTicketCard({
  ticket,
  now,
  handOver,
  onRecall,
  onDone,
}: {
  ticket: KdsTicket;
  now: number;
  /** A token order with nothing else cooking: "Handed over" (the guest took it). Otherwise "Served". */
  handOver: boolean;
  onRecall: (ticket: KdsTicket) => void;
  onDone: (ticket: KdsTicket) => void;
}) {
  const readyAt = ticketReadyAt(ticket);
  const readyFor = readyAt && now ? Math.max(0, Math.floor((now - Date.parse(readyAt)) / 60_000)) : null;
  const shown = ticket.items.slice(0, 4);
  const more = ticket.items.length - shown.length;

  return (
    <article className="flex w-64 shrink-0 flex-col overflow-hidden rounded-xl bg-white text-navy shadow-lg shadow-black/30 lg:w-auto">
      <header className="bg-emerald-600 px-3 py-2 text-white">
        <div className="flex items-center justify-between gap-2">
          <h3 className="min-w-0 truncate text-xl leading-tight font-black">{orderTitle(ticket)}</h3>
          <span className="shrink-0 text-sm font-bold">KOT {ticket.kot_no}</span>
        </div>
        <p className="text-sm font-semibold text-white/90">
          {readyFor === null ? "Ready" : readyFor === 0 ? "Ready just now" : `Ready ${readyFor} min ago`}
        </p>
      </header>
      <ul className="space-y-0.5 px-3 py-2 text-base font-semibold">
        {shown.map((item) => {
          const { name, size } = splitItemName(item);
          return (
            <li key={item.id} className="flex items-center gap-1.5">
              <span className="tabular font-black">{formatQty(item.quantity)}×</span>
              <VegMark type={item.food_type} />
              <span className="min-w-0 truncate">
                {name}
                {size ? ` (${size})` : ""}
              </span>
            </li>
          );
        })}
        {more > 0 ? <li className="text-sm text-slate-600">+ {more} more</li> : null}
      </ul>
      <div className="mt-auto grid grid-cols-2 gap-2 border-t border-slate-200 p-2">
        <button
          type="button"
          onClick={() => onRecall(ticket)}
          className="inline-flex h-11 items-center justify-center gap-1.5 rounded-lg border border-slate-300 bg-white text-sm font-bold text-navy outline-none hover:bg-slate-50 focus-visible:ring-3 focus-visible:ring-saffron/70"
        >
          <Undo2 className="size-4" aria-hidden />
          Recall
        </button>
        <button
          type="button"
          onClick={() => onDone(ticket)}
          className="inline-flex h-11 items-center justify-center gap-1.5 rounded-lg bg-navy text-sm font-bold text-white outline-none hover:bg-navy-soft focus-visible:ring-3 focus-visible:ring-saffron/70"
        >
          {handOver ? <PackageCheck className="size-4" aria-hidden /> : <Check className="size-4" aria-hidden />}
          {handOver ? "Handed over" : "Served"}
        </button>
      </div>
    </article>
  );
}
