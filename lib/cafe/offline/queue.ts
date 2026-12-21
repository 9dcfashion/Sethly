import { formatQty } from "@/lib/money";
import type { OfflineKot, OfflineKotDraft, OfflineKotLine, OfflineOrderRef, OfflineSnapshot } from "./types";

/**
 * Offline café orders, the pure part: numbering, the payload sent when the
 * internet is back, retry timing, what still needs a look, and the KOT slip the
 * tablet prints with no network. No React, no IndexedDB (store.ts), unit tested.
 */

/**
 * The running orders to keep for an outage: the board's full list replaces the saved
 * one; an order screen adds (or refreshes) its own order. At most 300.
 */
export function mergeOfflineOrders(
  saved: readonly OfflineOrderRef[] | undefined,
  next: { list: readonly OfflineOrderRef[]; replace: boolean } | null | undefined,
): OfflineOrderRef[] {
  if (!next) return [...(saved ?? [])];
  if (next.replace) return next.list.slice(0, 300);
  const ids = new Set(next.list.map((o) => o.orderId));
  return [...next.list, ...(saved ?? []).filter((o) => !ids.has(o.orderId))].slice(0, 300);
}

/** The order an order screen opened offline is about: from the saved orders, else a table that had it. */
export function findOfflineOrder(snapshot: Pick<OfflineSnapshot, "orders" | "tables"> | null | undefined, orderId: string): OfflineOrderRef | null {
  if (!snapshot || !orderId) return null;
  const saved = snapshot.orders?.find((o) => o.orderId === orderId);
  if (saved) return saved;
  const table = snapshot.tables.find((t) => t.orderId === orderId);
  return table && table.orderNo
    ? { orderId, orderNo: table.orderNo, orderType: "dine_in", tableId: table.id, tableName: table.name, customerName: null }
    : null;
}

/** "/app/orders/<id>": the order an address is about, or null (the board, or anything else). */
export function orderIdFromPath(pathname: string | null | undefined): string | null {
  const m = /^\/app\/orders\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/?$/i.exec(pathname ?? "");
  return m ? m[1].toLowerCase() : null;
}

/** "T1-3": the tablet's name and its own KOT count. */
export function offlineLabel(deviceLabel: string, seq: number): string {
  return `${deviceLabel.trim() || "T"}-${seq}`;
}

/** A tablet name: letters and digits, 1–6 characters ("T1", "PICKUP"). */
export function cleanDeviceLabel(value: string | null | undefined): string | null {
  const v = (value ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 6);
  return v || null;
}

/** A new queued KOT. */
export function newOfflineKot(args: {
  id: string;
  outletId: string;
  deviceLabel: string;
  seq: number;
  draft: OfflineKotDraft;
  now: number;
  printed: boolean;
}): OfflineKot {
  return {
    ...args.draft,
    id: args.id,
    outletId: args.outletId,
    label: offlineLabel(args.deviceLabel, args.seq),
    deviceLabel: args.deviceLabel,
    seq: args.seq,
    takenAt: args.now,
    printed: args.printed,
    status: "pending",
    attempts: 0,
    lastError: null,
    nextAttemptAt: 0,
    result: null,
    doneAt: null,
  };
}

/** What sync_offline_order receives. */
export function syncPayload(kot: OfflineKot) {
  return {
    client_uuid: kot.id,
    outlet_id: kot.outletId,
    order_type: kot.orderType,
    order_id: kot.orderId,
    table_id: kot.tableId,
    customer_name: kot.customerName,
    note: kot.note,
    offline_label: kot.label,
    taken_at: new Date(kot.takenAt).toISOString(),
    printed: kot.printed,
    items: kot.lines.map((l) => ({
      product_id: l.productId,
      quantity: l.quantity,
      modifier_ids: l.modifierIds,
      note: l.note,
      client_uuid: l.clientUuid,
      name: l.name,
    })),
  };
}

/** 5 s, 15 s, 45 s … up to 5 minutes between automatic tries. */
export function retryDelayMs(attempts: number): number {
  return Math.min(5_000 * 3 ** Math.max(attempts - 1, 0), 300_000);
}

/** KOTs to send now, oldest first (the kitchen gets them in the order they were taken). */
export function dueKots(kots: readonly OfflineKot[], now: number): OfflineKot[] {
  return kots
    .filter((k) => (k.status === "pending" || k.status === "syncing") && k.nextAttemptAt <= now)
    .sort((a, b) => a.takenAt - b.takenAt || a.seq - b.seq);
}

/** A synced KOT staff should still look at: notes from the server, or money taken offline to settle. */
export function needsLook(kot: OfflineKot): boolean {
  if (kot.doneAt) return false;
  if (kot.status === "failed") return true;
  if (kot.status !== "synced") return false;
  return (kot.result?.notes.length ?? 0) > 0 || !!kot.paid;
}

/** Synced KOTs older than a day with nothing left to look at can go. */
export function prunable(kot: OfflineKot, now: number): boolean {
  return kot.status === "synced" && !needsLook(kot) && now - kot.takenAt > 24 * 60 * 60 * 1000;
}

/** Running total of the dishes at the menu prices the tablet knows (add-ons not counted). */
export function linesTotal(lines: readonly Pick<OfflineKotLine, "pricePaise" | "quantity">[]): number {
  return lines.reduce((s, l) => s + Math.round(l.pricePaise * l.quantity), 0);
}

/** Add a dish to the draft: the same dish with no add-ons or note adds to its line. */
export function addLine(lines: readonly OfflineKotLine[], line: OfflineKotLine): OfflineKotLine[] {
  if (line.modifierIds.length === 0 && !line.note) {
    const i = lines.findIndex((l) => l.productId === line.productId && l.modifierIds.length === 0 && !l.note);
    if (i >= 0) return lines.map((l, j) => (j === i ? { ...l, quantity: Math.round((l.quantity + line.quantity) * 1000) / 1000 } : l));
  }
  return [...lines, line];
}

/** Change a draft line's quantity by `delta` (0 or less removes it). */
export function stepLine(lines: readonly OfflineKotLine[], clientUuid: string, delta: number): OfflineKotLine[] {
  return lines
    .map((l) => (l.clientUuid === clientUuid ? { ...l, quantity: Math.round((l.quantity + delta) * 1000) / 1000 } : l))
    .filter((l) => l.quantity > 0);
}

/** Why a server answer means "do not try again by itself". */
export function isFinalError(message: string): boolean {
  return /not allowed|permission|no longer on the menu|none of these dishes|not take restaurant orders|duplicate request/i.test(message);
}

const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c] ?? c);

function clock(ms: number): string {
  const ist = new Date(ms + 330 * 60_000);
  const h = ist.getUTCHours();
  const m = String(ist.getUTCMinutes()).padStart(2, "0");
  return `${h % 12 === 0 ? 12 : h % 12}:${m} ${h < 12 ? "am" : "pm"}`;
}

/** Where the order is going, as the kitchen reads it: "Table T4", "Takeaway · Riya". */
export function kotWhere(kot: Pick<OfflineKot, "orderType" | "tableName" | "customerName" | "orderNo">): string {
  const table = kot.tableName?.trim();
  if (kot.orderType === "dine_in" && table) return /^table\b/i.test(table) ? table : `Table ${table}`;
  const guest = kot.customerName?.trim();
  return kot.orderType === "takeaway" ? `Takeaway${guest ? ` · ${guest}` : ""}` : "Eat here";
}

/**
 * The KOT slip, printed by the tablet itself (no server): big dish lines for an
 * 80 mm or 58 mm printer, "OFFLINE KOT T1-3" on top so the kitchen knows the
 * kitchen screen will show it later as the same ticket.
 */
export function offlineKotHtml(kot: OfflineKot, outletName: string): string {
  const lines = kot.lines
    .map((l) => {
      const mods = l.modifierNames.length ? `<div class="mod">+ ${escapeHtml(l.modifierNames.join(", "))}</div>` : "";
      const note = l.note ? `<div class="note">${escapeHtml(l.note)}</div>` : "";
      return `<li><span class="q">${escapeHtml(formatQty(l.quantity))}×</span><span class="n">${escapeHtml(l.name)}${mods}${note}</span></li>`;
    })
    .join("");
  const meta = [outletName.trim(), kot.orderNo ? `Order #${kot.orderNo}` : "", clock(kot.takenAt), kot.takenBy?.trim() ?? ""]
    .filter(Boolean)
    .map(escapeHtml)
    .join(" · ");
  return `<!doctype html><html><head><meta charset="utf-8"><title>KOT ${escapeHtml(kot.label)}</title>
<style>
@page{margin:4mm}body{font-family:system-ui,sans-serif;margin:0;padding:8px;color:#000;width:72mm}
h1{font-size:20px;margin:0}.tag{display:inline-block;border:2px solid #000;padding:1px 6px;font-weight:800;font-size:14px;margin:4px 0}
.meta{font-size:13px;margin:2px 0}ul{list-style:none;padding:0;margin:8px 0;border-top:2px dashed #000;border-bottom:2px dashed #000}
li{display:flex;gap:8px;padding:6px 0;font-size:18px;font-weight:700}.q{min-width:36px}.mod{font-size:14px;font-weight:600}
.note{font-size:14px;font-weight:800;border:1px solid #000;padding:1px 4px;margin-top:2px}.foot{font-size:12px}
</style></head><body>
<div class="tag">OFFLINE KOT ${escapeHtml(kot.label)}</div>
<h1>${escapeHtml(kotWhere(kot))}</h1>
<p class="meta">${meta}</p>
${kot.note ? `<p class="note">${escapeHtml(kot.note)}</p>` : ""}
<ul>${lines}</ul>
<p class="foot">Taken with no internet. It reaches the kitchen screen as the same ticket when the tablet is back online.</p>
<script>window.onload=function(){window.print();}</script>
</body></html>`;
}
