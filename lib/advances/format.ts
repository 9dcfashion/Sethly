/**
 * Labels, times and messages for pre-orders and bookings. Pure functions only, unit tested.
 * All times are shown in IST (the business's clock), whatever the device's time zone.
 */
import type { Tone } from "@/components/shared/status-badge";
import { formatQty, formatINR } from "@/lib/money";
import type { AdvanceKind, AdvanceListRow, AdvanceStatus, Fulfilment, MoneyMode } from "./types";

const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

export const MONEY_MODES: readonly MoneyMode[] = ["cash", "upi", "card", "bank_transfer"];

export const MONEY_MODE_LABELS: Record<MoneyMode, string> = {
  cash: "Cash",
  upi: "UPI",
  card: "Card",
  bank_transfer: "Bank transfer",
};

/** History lines are written by the database with the raw mode ("by bank_transfer"): show the word the shop sees elsewhere. */
export function historyText(summary: string): string {
  // Also "after the upi refund failed" (refund_advance_after_failure writes the raw mode there too).
  return summary.replace(/ (by|the) (cash|upi|card|bank_transfer)\b/g, (_m, word: string, mode: MoneyMode) => ` ${word} ${MONEY_MODE_LABELS[mode]}`);
}

/**
 * A card or UPI refund goes back the way the advance came: name that card / UPI
 * on the refund voucher ("••1234, the card of RV/2627/00001"), so it can be
 * checked on paper (D16). Null when no receipt of that mode has a reference.
 */
export function refundReference(
  vouchers: ReadonlyArray<{ kind: string; mode: string; reference: string | null; voucher_number: string }>,
  mode: string,
): string | null {
  if (mode !== "card" && mode !== "upi") return null;
  const receipt = vouchers.find((v) => v.kind === "receipt" && v.mode === mode && v.reference?.trim());
  if (!receipt) return null;
  const ref = receipt.reference!.trim();
  const shown = mode === "card" && /^\d{4}$/.test(ref) ? `••${ref}` : ref;
  return `${shown}, the ${mode === "card" ? "card" : "UPI"} of ${receipt.voucher_number}`.slice(0, 100);
}

export const KIND_LABELS: Record<AdvanceKind, { one: string; title: string }> = {
  preorder: { one: "order", title: "Pre-order" },
  booking: { one: "booking", title: "Table booking" },
};

export const FULFILMENT_LABELS: Record<Fulfilment, string> = {
  pickup: "Pickup",
  delivery: "Home delivery",
  dine_in: "Dine-in",
};

/** Status words differ for a cake and a table: "Picked up" vs "Billed", "Pending" vs "Booked". */
export function statusLabel(status: AdvanceStatus, kind: AdvanceKind, fulfilment: Fulfilment = "pickup"): { label: string; tone: Tone } {
  if (kind === "booking") {
    switch (status) {
      case "pending":
      case "in_production":
        return { label: "Booked", tone: "blue" };
      case "ready":
        return { label: "Seated", tone: "indigo" };
      case "delivered":
        return { label: "Billed", tone: "green" };
      default:
        return { label: "Cancelled", tone: "red" };
    }
  }
  switch (status) {
    case "pending":
      return { label: "To make", tone: "amber" };
    case "in_production":
      return { label: "Making", tone: "indigo" };
    case "ready":
      return { label: "Ready", tone: "blue" };
    case "delivered":
      return { label: fulfilment === "delivery" ? "Delivered" : "Picked up", tone: "green" };
    default:
      return { label: "Cancelled", tone: "red" };
  }
}

/** The next production step and its button text, or null when there is none. */
export function nextStep(status: AdvanceStatus): { status: "in_production" | "ready"; label: string } | null {
  if (status === "pending") return { status: "in_production", label: "Start making" };
  if (status === "in_production") return { status: "ready", label: "Mark ready" };
  return null;
}

export function isOpen(status: AdvanceStatus): boolean {
  return status !== "delivered" && status !== "cancelled";
}

// ── Times (IST) ─────────────────────────────────────────────────────────────

function istShift(at: string | number | Date): Date {
  return new Date(new Date(at).getTime() + IST_OFFSET_MS);
}

/** "YYYY-MM-DD" of an instant in IST. */
export function istDay(at: string | number | Date): string {
  return istShift(at).toISOString().slice(0, 10);
}

/** "7:00 pm" in IST. */
export function istClock(at: string | number | Date): string {
  const d = istShift(at);
  const h = d.getUTCHours();
  const m = d.getUTCMinutes();
  const hour12 = h % 12 === 0 ? 12 : h % 12;
  return `${hour12}:${String(m).padStart(2, "0")} ${h < 12 ? "am" : "pm"}`;
}

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** "Sat 20 Dec" in IST. */
export function istDateLabel(at: string | number | Date): string {
  const d = istShift(at);
  return `${WEEKDAYS[d.getUTCDay()]} ${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}`;
}

/** Today's and tomorrow's IST dates ("YYYY-MM-DD"), for the date chips. */
export function todayAndTomorrow(now: number = Date.now()): { today: string; tomorrow: string } {
  return { today: istDay(now), tomorrow: istDay(now + DAY_MS) };
}

/** "Today, 7:00 pm", "Tomorrow, 10:30 am", "Yesterday, 6:00 pm", "Sat 20 Dec, 7:00 pm". */
export function dueLabel(dueAt: string, now: number = Date.now()): string {
  const day = istDay(dueAt);
  const today = istDay(now);
  const word =
    day === today ? "Today" : day === istDay(now + DAY_MS) ? "Tomorrow" : day === istDay(now - DAY_MS) ? "Yesterday" : istDateLabel(dueAt);
  return `${word}, ${istClock(dueAt)}`;
}

/** Late: the time has passed and the order is still open. */
export function isOverdue(dueAt: string, status: AdvanceStatus, now: number = Date.now()): boolean {
  return isOpen(status) && new Date(dueAt).getTime() < now;
}

/** An ISO instant → the value of an <input type="datetime-local"> in IST ("2026-12-20T19:00"). */
export function toIstInput(at: string | number | Date): string {
  return istShift(at).toISOString().slice(0, 16);
}

/** The value of an <input type="datetime-local"> (meant as IST) → ISO with +05:30. Null when blank or invalid. */
export function fromIstInput(value: string | null | undefined): string | null {
  const v = (value ?? "").trim();
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(v)) return null;
  const iso = `${v}:00+05:30`;
  return Number.isNaN(new Date(iso).getTime()) ? null : iso;
}

/** End of a booking: its own end, else two hours after it starts. */
export function bookingEnd(dueAt: string, endsAt: string | null): string {
  return endsAt ?? new Date(new Date(dueAt).getTime() + 2 * 60 * 60 * 1000).toISOString();
}

/**
 * The tile badge on the orders board: a table is "Reserved 8:00 pm" from three
 * hours before the booking until it ends.
 */
export function reservationVisible(dueAt: string, endsAt: string | null, now: number = Date.now()): boolean {
  const start = new Date(dueAt).getTime();
  const end = new Date(bookingEnd(dueAt, endsAt)).getTime();
  return now >= start - 3 * 60 * 60 * 1000 && now < end;
}

// ── Lists ───────────────────────────────────────────────────────────────────

/** "1.5 kg Custom cake, 2 × Candles" (short, for lists). */
export function itemLine(item: { description: string; quantity: number | string; unit_code: string }): string {
  const qty = formatQty(item.quantity);
  const unit = unitWord(item.unit_code);
  if (unit) return `${qty} ${unit} ${item.description}`;
  return Number(item.quantity) === 1 ? item.description : `${qty} × ${item.description}`;
}

export function itemsSummary(items: ReadonlyArray<{ description: string; quantity: number | string; unit_code: string }>, max = 3): string {
  const parts = items.slice(0, max).map(itemLine);
  if (items.length > max) parts.push(`+${items.length - max} more`);
  return parts.join(", ");
}

/** Weighed units read as words on the slip; counted units are left out ("2 × Candles"). */
export function unitWord(unitCode: string): string | null {
  switch (unitCode.toUpperCase()) {
    case "KGS":
      return "kg";
    case "GMS":
      return "g";
    case "LTR":
      return "L";
    case "MLT":
      return "ml";
    case "MTR":
      return "m";
    default:
      return null;
  }
}

export interface ProductionGroup {
  key: string;
  title: string;
  rows: AdvanceListRow[];
}

/**
 * The production list: open pre-orders due today and tomorrow (and anything
 * overdue), earliest first, grouped by day. Bookings are left out unless they
 * have food to make.
 */
export function productionGroups(rows: readonly AdvanceListRow[], now: number = Date.now()): ProductionGroup[] {
  const today = istDay(now);
  const tomorrow = istDay(now + DAY_MS);
  const groups: Record<string, ProductionGroup> = {
    late: { key: "late", title: "Late", rows: [] },
    today: { key: "today", title: `Today · ${istDateLabel(now)}`, rows: [] },
    tomorrow: { key: "tomorrow", title: `Tomorrow · ${istDateLabel(now + DAY_MS)}`, rows: [] },
  };
  const sorted = [...rows].sort((a, b) => new Date(a.due_at).getTime() - new Date(b.due_at).getTime() || a.order_no - b.order_no);
  for (const r of sorted) {
    if (!isOpen(r.status)) continue;
    if (r.kind === "booking" && r.items.length === 0) continue;
    const day = istDay(r.due_at);
    if (day < today) groups.late.rows.push(r);
    else if (day === today) groups.today.rows.push(r);
    else if (day === tomorrow) groups.tomorrow.rows.push(r);
  }
  return [groups.late, groups.today, groups.tomorrow].filter((g) => g.rows.length > 0);
}

// ── Change history ──────────────────────────────────────────────────────────

export interface ChangeSnapshot {
  customer_name: string;
  customer_phone: string | null;
  due_at: string;
  ends_at: string | null;
  party_size: number | null;
  fulfilment: Fulfilment;
  delivery_address: string | null;
  note: string | null;
  photo_path: string | null;
  estimate_paise: number;
  items: ReadonlyArray<{ description: string; quantity: number | string; unit_code: string; unit_price_paise: number; note: string | null }>;
  tables: readonly string[];
}

/**
 * One line for the history: "Time Sat 20 Dec, 7:00 pm → Sat 20 Dec, 8:00 pm;
 * Custom cake 1.5 kg → 1.6 kg; new photo; total ₹2,400.00 → ₹2,560.00".
 */
export function describeChanges(before: ChangeSnapshot, after: ChangeSnapshot): string {
  const parts: string[] = [];
  if (before.customer_name.trim() !== after.customer_name.trim()) parts.push(`name ${before.customer_name} → ${after.customer_name}`);
  if ((before.customer_phone ?? "") !== (after.customer_phone ?? "")) parts.push("mobile changed");
  if (new Date(before.due_at).getTime() !== new Date(after.due_at).getTime()) {
    parts.push(`time ${istDateLabel(before.due_at)}, ${istClock(before.due_at)} → ${istDateLabel(after.due_at)}, ${istClock(after.due_at)}`);
  }
  if ((before.ends_at ?? "") !== (after.ends_at ?? "") && !(before.ends_at && after.ends_at && new Date(before.ends_at).getTime() === new Date(after.ends_at).getTime())) {
    parts.push("end time changed");
  }
  if ((before.party_size ?? 0) !== (after.party_size ?? 0)) parts.push(`guests ${before.party_size ?? "–"} → ${after.party_size ?? "–"}`);
  if (before.fulfilment !== after.fulfilment) parts.push(`${FULFILMENT_LABELS[before.fulfilment]} → ${FULFILMENT_LABELS[after.fulfilment]}`);
  if ((before.delivery_address ?? "") !== (after.delivery_address ?? "")) parts.push("address changed");
  if ((before.note ?? "") !== (after.note ?? "")) parts.push("note changed");
  if ((before.photo_path ?? "") !== (after.photo_path ?? "")) parts.push(after.photo_path ? "new photo" : "photo removed");

  const key = (i: { description: string }) => i.description.trim().toLowerCase();
  const old = new Map(before.items.map((i) => [key(i), i]));
  const now = new Map(after.items.map((i) => [key(i), i]));
  for (const [k, i] of now) {
    const was = old.get(k);
    if (!was) {
      parts.push(`added ${itemLine(i)}`);
      continue;
    }
    if (Number(was.quantity) !== Number(i.quantity)) {
      const unit = unitWord(i.unit_code);
      parts.push(`${i.description} ${formatQty(was.quantity)}${unit ? ` ${unit}` : ""} → ${formatQty(i.quantity)}${unit ? ` ${unit}` : ""}`);
    }
    if (Number(was.unit_price_paise) !== Number(i.unit_price_paise)) {
      parts.push(`${i.description} price ${formatINR(was.unit_price_paise)} → ${formatINR(i.unit_price_paise)}`);
    }
    if ((was.note ?? "") !== (i.note ?? "")) parts.push(`${i.description}: ${i.note ? `"${i.note}"` : "note removed"}`);
  }
  for (const [k, i] of old) if (!now.has(k)) parts.push(`removed ${i.description}`);

  const tablesBefore = [...before.tables].sort().join(", ");
  const tablesAfter = [...after.tables].sort().join(", ");
  if (tablesBefore !== tablesAfter) parts.push(`tables ${tablesBefore || "none"} → ${tablesAfter || "none"}`);
  if (before.estimate_paise !== after.estimate_paise) parts.push(`total ${formatINR(before.estimate_paise)} → ${formatINR(after.estimate_paise)}`);

  if (parts.length === 0) return "Saved with no changes";
  const text = parts.join("; ");
  return (text.charAt(0).toUpperCase() + text.slice(1)).slice(0, 1000);
}

// ── Messages (WhatsApp / share sheet) ───────────────────────────────────────

/** The confirmation sent when an order or booking is taken or changed. */
export function orderShareText(args: {
  businessName: string;
  kind: AdvanceKind;
  orderNo: number;
  dueAt: string;
  items: ReadonlyArray<{ description: string; quantity: number | string; unit_code: string }>;
  partySize?: number | null;
  tables?: readonly string[];
  estimatePaise: number;
  advancePaise: number;
  changed?: boolean;
}): string {
  const shop = args.businessName.trim() || "us";
  const lines: string[] = [];
  const when = `${istDateLabel(args.dueAt)}, ${istClock(args.dueAt)}`;
  if (args.kind === "booking") {
    lines.push(`${args.changed ? "Your booking is updated" : "Your table is booked"} at ${shop}.`);
    lines.push(`Booking #${args.orderNo}: ${when}${args.partySize ? `, ${args.partySize} guests` : ""}`);
    if (args.tables && args.tables.length > 0) lines.push(`Table: ${args.tables.join(", ")}`);
  } else {
    lines.push(`${args.changed ? "Your order is updated" : "Thank you for your order"} at ${shop}.`);
    lines.push(`Order #${args.orderNo}, ready ${when}`);
  }
  if (args.items.length > 0) lines.push(itemsSummary(args.items, 5));
  if (args.estimatePaise > 0) lines.push(`Total: ${formatINR(args.estimatePaise)}`);
  if (args.advancePaise > 0) lines.push(`Advance paid: ${formatINR(args.advancePaise)}`);
  if (args.estimatePaise > 0) {
    const balance = Math.max(args.estimatePaise - args.advancePaise, 0);
    lines.push(balance > 0 ? `Balance to pay: ${formatINR(balance)}` : "Fully paid");
  }
  return lines.join("\n");
}

/** The message sent with a receipt or refund voucher. */
export function voucherShareText(args: {
  businessName: string;
  kind: "receipt" | "refund";
  voucherNumber: string;
  amountPaise: number;
  orderNo: number;
  balancePaise?: number | null;
}): string {
  const shop = args.businessName.trim() || "us";
  const lines =
    args.kind === "receipt"
      ? [`Advance received with thanks at ${shop}.`, `Receipt ${args.voucherNumber}: ${formatINR(args.amountPaise)} for order #${args.orderNo}`]
      : [`Your advance is refunded by ${shop}.`, `Refund ${args.voucherNumber}: ${formatINR(args.amountPaise)} for order #${args.orderNo}`];
  if (args.kind === "receipt" && args.balancePaise && args.balancePaise > 0) lines.push(`Balance to pay: ${formatINR(args.balancePaise)}`);
  return lines.join("\n");
}
