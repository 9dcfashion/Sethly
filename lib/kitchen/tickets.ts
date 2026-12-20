import { partIds } from "@/lib/cafe/kds-parts";
import type { FoodType, ItemStatus, KitchenTicket, KitchenTicketItem, SettableItemStatus } from "@/lib/restaurant/types";

/**
 * Pure helpers for the kitchen display (/app/kitchen): timer colours, station
 * filtering, the cooking / ready split and the optimistic status changes. No
 * React and no network, so the rules are unit tested (tickets.test.ts).
 */

// ── Types ────────────────────────────────────────────────────────────────────

/** A ticket item as the kitchen screen shows it: with the dish's veg mark. */
export interface KdsItem extends KitchenTicketItem {
  food_type: FoodType | null;
}

/** One KOT on the kitchen screen (see `KitchenTicket`), items with veg marks. */
export interface KdsTicket extends Omit<KitchenTicket, "items"> {
  items: KdsItem[];
  /**
   * Dishes of this KOT cancelled after the kitchen got them, not yet marked "Seen":
   * shown struck through with the reason so the cook stops (lib/both/cancels.ts).
   */
  cancelled?: KdsCancelledItem[];
  /** The whole order was cancelled. */
  order_cancelled?: boolean;
}

/** A dish the kitchen had that was cancelled (or cut down: the cancelled part is its own line). */
export interface KdsCancelledItem {
  id: string;
  name: string;
  variant_label: string | null;
  quantity: number;
  unit_code: string;
  modifiers: string[];
  note: string | null;
  station_id: string | null;
  /** Why it was cancelled ("Guest changed their mind"), without the "Order cancelled:" prefix. */
  reason: string | null;
  voided_at: string | null;
  food_type: FoodType | null;
}

/** The ticket has cancelled dishes the kitchen has not marked "Seen". */
export function hasCancels(ticket: Pick<KdsTicket, "cancelled">): boolean {
  return (ticket.cancelled?.length ?? 0) > 0;
}

/** Ids of the cancelled dishes on a ticket (what "Seen" marks). */
export function cancelledItemIds(ticket: Pick<KdsTicket, "cancelled">): string[] {
  return (ticket.cancelled ?? []).map((i) => i.id);
}

export interface KdsStation {
  id: string;
  name: string;
}

// ── Timers ───────────────────────────────────────────────────────────────────

/** `ok` until half the alert time, `warn` (amber) until the alert time, then `late` (orange). */
export type TimerTone = "ok" | "warn" | "late";

/** The outlet setting is 1..120 minutes; anything odd falls back to 10. */
export function alertMinutesOf(value: unknown): number {
  const n = Math.round(Number(value));
  return Number.isFinite(n) && n >= 1 && n <= 120 ? n : 10;
}

export function timerTone(elapsedMs: number, alertMinutes: number): TimerTone {
  const alertMs = alertMinutesOf(alertMinutes) * 60_000;
  if (elapsedMs >= alertMs) return "late";
  if (elapsedMs >= alertMs / 2) return "warn";
  return "ok";
}

/** "04:07" under an hour, "1:04:07" after; never negative (a clock a little ahead shows 00:00). */
export function formatElapsed(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const pad = (n: number) => String(n).padStart(2, "0");
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
}

/**
 * Milliseconds since the KOT was sent. `now` is 0 during the server render and
 * hydration (no clock yet): the age the loader computed is used then, so both
 * renders agree.
 */
export function ticketElapsedMs(ticket: Pick<KdsTicket, "created_at" | "age_minutes">, now: number): number {
  const sent = Date.parse(ticket.created_at);
  if (!now || !Number.isFinite(sent)) return Math.max(0, ticket.age_minutes) * 60_000;
  return Math.max(0, now - sent);
}

/** When the last item of the ticket became ready (null while something is still cooking). */
export function ticketReadyAt(ticket: Pick<KdsTicket, "items">): string | null {
  let latest: string | null = null;
  for (const item of ticket.items) {
    if (item.status !== "ready") return null;
    if (item.ready_at && (!latest || item.ready_at > latest)) latest = item.ready_at;
  }
  return latest;
}

// ── Stations ─────────────────────────────────────────────────────────────────

/** The station a `?station=` value names, or null for "All" (unknown ids fall back to All). */
export function resolveStation(value: string | null | undefined, stations: readonly KdsStation[]): string | null {
  if (!value) return null;
  return stations.some((s) => s.id === value) ? value : null;
}

/**
 * The tickets one station works on: its own items plus items with no station
 * (open items and dishes nobody assigned), so nothing is ever invisible to the
 * kitchen. Pass the screen's `stations` too: an item whose station is not among
 * them (switched off after the KOT went in) also counts as unassigned. Tickets
 * with nothing left for the station drop out. Null = every item.
 */
export function ticketsForStation<T extends KdsTicket>(
  tickets: readonly T[],
  stationId: string | null,
  stations?: readonly KdsStation[],
): T[] {
  if (!stationId) return [...tickets];
  const known = stations ? new Set(stations.map((s) => s.id)) : null;
  const forStation = (i: Pick<KdsItem, "station_id">) =>
    i.station_id === stationId || i.station_id === null || (known !== null && !known.has(i.station_id));
  const out: T[] = [];
  for (const ticket of tickets) {
    const items = ticket.items.filter(forStation);
    const cancelled = (ticket.cancelled ?? []).filter(forStation);
    if (items.length === 0 && cancelled.length === 0) continue;
    out.push({ ...ticket, items, cancelled, all_ready: items.length > 0 && items.every((i) => i.status === "ready") });
  }
  return out;
}

const compareText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/**
 * Cooking tickets oldest first (the first one in is the first one out), and the
 * "Ready" tray with the most recently finished first (easy to recall a mistake).
 */
export function splitTickets<T extends KdsTicket>(tickets: readonly T[]): { cooking: T[]; ready: T[] } {
  const cooking: T[] = [];
  const ready: T[] = [];
  for (const ticket of tickets) {
    if (ticket.items.length === 0 && !hasCancels(ticket)) continue;
    // A cancellation the kitchen has not seen keeps the ticket on the main board, where the cook looks.
    (!hasCancels(ticket) && ticket.items.every((i) => i.status === "ready") ? ready : cooking).push(ticket);
  }
  cooking.sort((a, b) => compareText(a.created_at, b.created_at) || a.kot_no - b.kot_no);
  ready.sort(
    (a, b) =>
      compareText(ticketReadyAt(b) ?? b.created_at, ticketReadyAt(a) ?? a.created_at) || compareText(b.created_at, a.created_at),
  );
  return { cooking, ready };
}

// ── Taps ─────────────────────────────────────────────────────────────────────

/** Tapping an item: new → cooking → ready, and a ready item goes back to cooking (undo). */
export function nextItemStatus(status: ItemStatus): SettableItemStatus | null {
  switch (status) {
    case "sent":
      return "preparing";
    case "preparing":
      return "ready";
    case "ready":
      return "preparing";
    default:
      return null;
  }
}

/** "All ready": every item of the ticket that is not ready yet. */
export function bumpItemIds(ticket: Pick<KdsTicket, "items">): string[] {
  return ticket.items.filter((i) => i.status === "sent" || i.status === "preparing").flatMap(partIds);
}

/** Recall / served from the Ready tray: the ticket's ready items. */
export function readyItemIds(ticket: Pick<KdsTicket, "items">): string[] {
  return ticket.items.filter((i) => i.status === "ready").flatMap(partIds);
}

/** Every ready item of an order across its tickets (handing over serves them all). */
export function orderReadyItemIds(tickets: readonly KdsTicket[], orderId: string): string[] {
  return tickets.filter((t) => t.order_id === orderId).flatMap(readyItemIds);
}

/**
 * The board after a status change, before the server confirms it (optimistic
 * UI). Served items leave the screen; a ticket with nothing left disappears.
 */
export function applyItemStatus<T extends KdsTicket>(
  tickets: readonly T[],
  itemIds: readonly string[],
  status: SettableItemStatus,
  nowIso: string,
): T[] {
  const ids = new Set(itemIds);
  if (ids.size === 0) return [...tickets];
  const out: T[] = [];
  for (const ticket of tickets) {
    if (!ticket.items.some((i) => ids.has(i.id))) {
      out.push(ticket);
      continue;
    }
    const items: KdsItem[] = [];
    for (const item of ticket.items) {
      if (!ids.has(item.id) || item.status === status) {
        items.push(item);
      } else if (status !== "served") {
        items.push({ ...item, status, ready_at: status === "ready" ? nowIso : null });
      }
    }
    if (items.length === 0 && !hasCancels(ticket)) continue;
    out.push({ ...ticket, items, all_ready: items.length > 0 && items.every((i) => i.status === "ready") });
  }
  return out;
}

/** The board after "Seen" on cancelled dishes, before the server confirms it. */
export function applyCancelSeen<T extends KdsTicket>(tickets: readonly T[], itemIds: readonly string[]): T[] {
  const ids = new Set(itemIds);
  if (ids.size === 0) return [...tickets];
  const out: T[] = [];
  for (const ticket of tickets) {
    if (!(ticket.cancelled ?? []).some((i) => ids.has(i.id))) {
      out.push(ticket);
      continue;
    }
    const cancelled = (ticket.cancelled ?? []).filter((i) => !ids.has(i.id));
    if (ticket.items.length === 0 && cancelled.length === 0) continue;
    out.push({ ...ticket, cancelled });
  }
  return out;
}

/** Cancelled dishes this screen has not seen before (for the chime). */
export function unseenCancelIds(seen: ReadonlySet<string>, tickets: readonly Pick<KdsTicket, "cancelled">[]): string[] {
  return tickets.flatMap((t) => cancelledItemIds(t)).filter((id) => !seen.has(id));
}

/** KOTs on the board that this screen has not seen before (for the new-ticket chime). */
export function unseenTicketIds(seen: ReadonlySet<string>, tickets: readonly Pick<KdsTicket, "kot_id">[]): string[] {
  return tickets.filter((t) => !seen.has(t.kot_id)).map((t) => t.kot_id);
}

// ── Display ──────────────────────────────────────────────────────────────────

/**
 * The dish name and the size as separate parts, so the size can stand out on
 * the ticket ("Latte" + "Large"). A name that already contains the size keeps it.
 */
export function splitItemName(item: Pick<KdsItem, "name" | "variant_label">): { name: string; size: string | null } {
  const name = item.name.trim();
  const size = item.variant_label?.trim() || null;
  if (!size || name.toLowerCase().includes(size.toLowerCase())) return { name, size: null };
  return { name, size };
}

/** "Riya" from "Riya Sharma": what a pickup screen or ticket calls the guest. */
export function guestFirstName(name: string | null | undefined): string | null {
  const first = name?.trim().split(/\s+/)[0] ?? "";
  if (!first) return null;
  return first.length > 14 ? `${first.slice(0, 13)}…` : first;
}
