/**
 * Own delivery: where an order is on the delivery board, what the rider
 * collects, the change he carries and what he owes at the end of the shift.
 * Pure functions, unit tested; the database repeats the money sums in
 * record_rider_handover (migration 20261219090100).
 */
import { formatINR } from "@/lib/money";

export const COLLECT_MODES = ["cash", "rider_upi", "upi", "card", "prepaid"] as const;
export type CollectMode = (typeof COLLECT_MODES)[number];

/** On the order and the rider slip. */
export const COLLECT_MODE_LABELS: Record<CollectMode, string> = {
  cash: "Cash on delivery",
  rider_upi: "UPI to the rider",
  upi: "UPI to the shop",
  card: "Card at the door",
  prepaid: "Paid already",
};

/** Short, for toggles. */
export const COLLECT_MODE_SHORT: Record<CollectMode, string> = {
  cash: "Cash",
  rider_upi: "UPI to rider",
  upi: "UPI to shop",
  card: "Card",
  prepaid: "Paid",
};

export function isCollectMode(value: unknown): value is CollectMode {
  return typeof value === "string" && (COLLECT_MODES as readonly string[]).includes(value);
}

/** The rider brings this money back (cash, or to his own UPI). */
export function riderCollects(mode: string | null | undefined): boolean {
  return mode === null || mode === undefined || mode === "cash" || mode === "rider_upi";
}

export type DeliveryStage = "preparing" | "out" | "delivered" | "refused";

export const DELIVERY_STAGE_LABELS: Record<DeliveryStage, string> = {
  preparing: "Preparing",
  out: "Out for delivery",
  delivered: "Delivered",
  refused: "Refused at door",
};

export function deliveryStage(o: { dispatched_at?: string | null; delivered_at?: string | null; refused_at?: string | null }): DeliveryStage {
  if (o.refused_at) return "refused";
  if (o.delivered_at) return "delivered";
  if (o.dispatched_at) return "out";
  return "preparing";
}

/** Change for the note the guest pays with: ₹2,000 for ₹1,050 → ₹950. Null when none is due. */
export function changeDue(totalPaise: number, payWithPaise: number | null | undefined): number | null {
  if (!payWithPaise || payWithPaise <= totalPaise) return null;
  return payWithPaise - totalPaise;
}

/** "Carry ₹950 change: more than his ₹500 float." Null when the float covers it. */
export function floatWarning(changePaise: number | null, floatPaise: number | null | undefined): string | null {
  if (!changePaise || changePaise <= 0) return null;
  const float = floatPaise ?? 0;
  if (changePaise <= float) return null;
  return float > 0
    ? `Change of ${formatINR(changePaise)} is more than the rider's float of ${formatINR(float)}. Give him more change.`
    : `Give the rider ${formatINR(changePaise)} in change.`;
}

/** One of the rider's orders at the hand-over. */
export interface ShiftOrder {
  id: string;
  order_no: number;
  /** The bill (0 when refused at the door). */
  total_paise: number;
  collect_mode: string | null;
  refused: boolean;
}

export interface HandoverTotals {
  count: number;
  totalPaise: number;
  /** Paid to the shop (before it left, or UPI / card at the door). */
  prepaidPaise: number;
  cashDuePaise: number;
  riderUpiDuePaise: number;
  floatPaise: number;
  /** Cash due + the float he took out. */
  cashToHandOverPaise: number;
}

/** Same sums as record_rider_handover. */
export function handoverTotals(orders: readonly ShiftOrder[], floatPaise: number): HandoverTotals {
  const t: HandoverTotals = { count: orders.length, totalPaise: 0, prepaidPaise: 0, cashDuePaise: 0, riderUpiDuePaise: 0, floatPaise, cashToHandOverPaise: 0 };
  for (const o of orders) {
    if (o.refused) continue;
    t.totalPaise += o.total_paise;
    const mode = o.collect_mode ?? "cash";
    if (mode === "cash") t.cashDuePaise += o.total_paise;
    else if (mode === "rider_upi") t.riderUpiDuePaise += o.total_paise;
    else t.prepaidPaise += o.total_paise;
  }
  t.cashToHandOverPaise = t.cashDuePaise + floatPaise;
  return t;
}

export type FloatMove = { rider_id: string | null; amount_paise: number | string; created_at: string };

/** Float each rider took from the drawer after his last hand-over (what the next hand-over expects back). */
export function floatsOutSince(moves: readonly FloatMove[], handovers: ReadonlyArray<{ rider_id: string; created_at: string }>): Record<string, number> {
  const last: Record<string, string> = {};
  for (const h of handovers) if (!last[h.rider_id] || h.created_at > last[h.rider_id]) last[h.rider_id] = h.created_at;
  const out: Record<string, number> = {};
  for (const m of moves) {
    if (!m.rider_id || (last[m.rider_id] && m.created_at <= last[m.rider_id])) continue;
    out[m.rider_id] = (out[m.rider_id] ?? 0) + (Number(m.amount_paise) || 0);
  }
  return out;
}

/** Expected − received (positive: short; negative: he gave more). */
export function handoverShort(totals: HandoverTotals, cashPaise: number, riderUpiPaise: number): number {
  return totals.cashToHandOverPaise + totals.riderUpiDuePaise - (cashPaise + riderUpiPaise);
}

/** What a bill posted at the hand-over is paid with, for each way the guest paid. */
export function settleModeFor(mode: string | null | undefined): { mode: "cash" | "upi" | "card"; riderUpi: boolean } {
  if (mode === "rider_upi") return { mode: "upi", riderUpi: true };
  if (mode === "upi" || mode === "prepaid") return { mode: "upi", riderUpi: false };
  if (mode === "card") return { mode: "card", riderUpi: false };
  return { mode: "cash", riderUpi: false };
}

export interface SlipInput {
  outletName: string;
  orderNo: number;
  customerName: string | null;
  /** Shown as typed (already formatted). */
  phone: string | null;
  address: string | null;
  note: string | null;
  items: Array<{ quantity: string; name: string }>;
  totalPaise: number;
  collectMode: string | null;
  /** The order's bill is already paid. */
  paid: boolean;
  payWithPaise: number | null;
  riderName: string | null;
  riderFloatPaise: number | null;
}

export interface RiderSlip {
  title: string;
  /** "Collect ₹1,050 cash", or "PAID: collect nothing". */
  collect: string;
  change: string | null;
  warning: string | null;
  lines: string[];
}

/** The rider slip: printed, or shared to the rider's WhatsApp. */
export function buildRiderSlip(s: SlipInput): RiderSlip {
  const mode = s.collectMode ?? "cash";
  const due = !s.paid && riderCollects(mode);
  const collect = s.paid || mode === "prepaid"
    ? "PAID: collect nothing"
    : mode === "rider_upi"
      ? `Collect ${formatINR(s.totalPaise)} by UPI to your phone`
      : mode === "upi"
        ? `Collect ${formatINR(s.totalPaise)} by UPI to the shop QR`
        : mode === "card"
          ? `Collect ${formatINR(s.totalPaise)} by card`
          : `Collect ${formatINR(s.totalPaise)} cash`;
  const change = due && mode === "cash" ? changeDue(s.totalPaise, s.payWithPaise) : null;
  const changeText = change ? `Guest pays with ${formatINR(s.payWithPaise ?? 0)}: give back ${formatINR(change)}` : null;
  const warning = change ? floatWarning(change, s.riderFloatPaise) : null;
  const lines = [
    `${s.outletName} · Delivery #${s.orderNo}`,
    s.riderName ? `Rider: ${s.riderName}` : null,
    [s.customerName, s.phone].filter(Boolean).join(" · ") || null,
    s.address ? `Address: ${s.address}` : null,
    s.note ? `Note: ${s.note}` : null,
    ...s.items.map((i) => `${i.quantity} x ${i.name}`),
    collect,
    changeText,
  ].filter((l): l is string => !!l);
  return { title: `Delivery #${s.orderNo}`, collect, change: changeText, warning, lines };
}

/** wa.me link with the slip for the rider's phone (E.164 without the +). */
export function riderWhatsAppUrl(phone: string | null | undefined, slip: RiderSlip): string | null {
  const digits = phone?.replace(/\D/g, "") ?? "";
  if (digits.length < 10) return null;
  return `https://wa.me/${digits.length === 10 ? `91${digits}` : digits}?text=${encodeURIComponent(slip.lines.join("\n"))}`;
}
