/**
 * Pure helpers for the Day close screen: reading a summary (live or a stored
 * snapshot), the cash-drawer check and the date in the URL. No server or
 * browser APIs here, so both sides and the unit tests can use them.
 */
import { normaliseMobile } from "@/lib/gst/validators";
import type {
  DayCancelledOrder,
  DayItemEvent,
  DayItemEvents,
  DayPaymentMode,
  DayRunningOrder,
  DaySettledMode,
  DayStaffEvents,
  DayStaffShare,
  DaySummary,
  DayTopDish,
} from "./types";

export const PAYMENT_MODE_NAMES: Readonly<Record<string, string>> = {
  cash: "Cash",
  upi: "UPI",
  card: "Card",
  bank_transfer: "Bank transfer",
  cheque: "Cheque",
  // Paid with a credit note's balance: no money came in that day.
  store_credit: "Credit note (no money in)",
  // Paid with an advance taken earlier (receipt voucher): no money came in that day.
  advance: "Advance paid earlier (no money in)",
  // Specialist trades: an old item, a finance company or a bank pays, or a gift voucher sold earlier.
  exchange: "Old item in exchange (no money in)",
  finance: "Finance (EMI) (no money in today)",
  bank_offer: "Bank offer (no money in today)",
  voucher: "Gift voucher (no money in)",
  // An app / marketplace order: the app pays it in its payout, not today.
  channel: "Paid on the app (comes in its payout)",
};

/**
 * Payment modes that settle a bill without money coming in that day: an advance or a gift
 * voucher taken earlier, a credit note, an old item, a finance company or a bank paying later.
 */
export const NO_MONEY_MODES: ReadonlySet<string> = new Set(["advance", "store_credit", "exchange", "finance", "bank_offer", "voucher", "channel"]);

export function paymentModeName(mode: string): string {
  return PAYMENT_MODE_NAMES[mode] ?? mode;
}

// ── Reading JSON from the database defensively ───────────────────────────────

type Json = Record<string, unknown>;

function obj(value: unknown): Json {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Json) : {};
}

function arr(value: unknown): Json[] {
  return Array.isArray(value) ? value.map(obj) : [];
}

function num(value: unknown): number {
  const n = typeof value === "number" ? value : typeof value === "string" ? Number(value) : NaN;
  return Number.isFinite(n) ? n : 0;
}

function str(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function bool(value: unknown): boolean {
  return value === true;
}

function staffShares(value: unknown): DayStaffShare[] {
  return arr(value).map((s) => ({
    user_id: str(s.user_id),
    name: str(s.name) ?? "Unknown",
    count: num(s.count),
    amount_paise: num(s.amount_paise),
  }));
}

function staffEvents(value: unknown): DayStaffEvents {
  const v = obj(value);
  return { count: num(v.count), amount_paise: num(v.amount_paise), by_staff: staffShares(v.by_staff) };
}

function itemEvents(value: unknown): DayItemEvents {
  const v = obj(value);
  return {
    ...staffEvents(v),
    items: arr(v.items).map(
      (i): DayItemEvent => ({
        id: str(i.id) ?? "",
        name: str(i.name) ?? "Item",
        variant_label: str(i.variant_label),
        food_type: (str(i.food_type) as DayItemEvent["food_type"]) ?? null,
        quantity: num(i.quantity),
        amount_paise: num(i.amount_paise),
        reason: str(i.reason),
        by_name: str(i.by_name) ?? "Unknown",
        order_no: num(i.order_no),
        happened_at: str(i.happened_at),
      }),
    ),
  };
}

/**
 * A summary from `day_close_summary()` or `day_closes.summary`, with every field present.
 * Older or partial snapshots read as zeros and empty lists instead of crashing the page.
 */
export function normalizeSummary(raw: unknown, fallback: { date: string; outletId: string; outletName: string }): DaySummary {
  const s = obj(raw);
  const outlet = obj(s.outlet);
  const sales = obj(s.sales);
  const cancelledBills = obj(s.cancelled_bills);
  const payments = obj(s.payments);
  const tabs = obj(s.tabs);
  const cash = obj(s.cash);
  const orders = obj(s.orders);
  const cancelled = obj(orders.cancelled);
  const running = obj(orders.running);

  return {
    version: num(s.version) || 1,
    date: str(s.date) ?? fallback.date,
    outlet: { id: str(outlet.id) ?? fallback.outletId, name: str(outlet.name) ?? fallback.outletName },
    generated_at: str(s.generated_at),
    sales: {
      bill_count: num(sales.bill_count),
      total_paise: num(sales.total_paise),
      average_paise: num(sales.average_paise),
      taxable_paise: num(sales.taxable_paise),
      tax_paise: num(sales.tax_paise),
      discount_paise: num(sales.discount_paise),
      due_paise: num(sales.due_paise),
    },
    cancelled_bills: { count: num(cancelledBills.count), total_paise: num(cancelledBills.total_paise) },
    payments: paymentsOf(payments),
    tabs: { count: num(tabs.count), total_paise: num(tabs.total_paise) },
    cash: {
      bills_paise: num(cash.bills_paise),
      collections_paise: num(cash.collections_paise),
      received_paise: num(cash.received_paise),
      advances_paise: num(cash.advances_paise),
      tips_paise: num(cash.tips_paise),
      refunds_paise: num(cash.refunds_paise),
      expected_paise: num(cash.expected_paise),
    },
    discounts: staffEvents(s.discounts),
    voids: itemEvents(s.voids),
    comps: itemEvents(s.comps),
    orders: {
      count: num(orders.count),
      guests: num(orders.guests),
      by_type: arr(orders.by_type).map((t) => ({
        order_type: (str(t.order_type) ?? "takeaway") as DaySummary["orders"]["by_type"][number]["order_type"],
        count: num(t.count),
        sales_paise: num(t.sales_paise),
      })),
      by_channel: arr(orders.by_channel).map((c) => ({
        channel: (str(c.channel) ?? "counter") as DaySummary["orders"]["by_channel"][number]["channel"],
        count: num(c.count),
      })),
      cancelled: {
        count: num(cancelled.count),
        after_kot: num(cancelled.after_kot),
        list: arr(cancelled.list).map(
          (o): DayCancelledOrder => ({
            id: str(o.id) ?? "",
            order_no: num(o.order_no),
            order_type: (str(o.order_type) ?? "takeaway") as DayCancelledOrder["order_type"],
            channel: (str(o.channel) ?? "counter") as DayCancelledOrder["channel"],
            reason: str(o.reason),
            by_name: str(o.by_name) ?? "Unknown",
            rejected: bool(o.rejected),
            items_sent: num(o.items_sent),
            sent_amount_paise: num(o.sent_amount_paise),
            cancelled_at: str(o.cancelled_at),
          }),
        ),
      },
      running: {
        count: num(running.count),
        pending: num(running.pending),
        open: num(running.open),
        billed: num(running.billed),
        amount_paise: num(running.amount_paise),
        list: arr(running.list).map(
          (o): DayRunningOrder => ({
            id: str(o.id) ?? "",
            order_no: num(o.order_no),
            order_date: str(o.order_date) ?? fallback.date,
            status: (str(o.status) ?? "open") as DayRunningOrder["status"],
            order_type: (str(o.order_type) ?? "takeaway") as DayRunningOrder["order_type"],
            table_name: str(o.table_name),
            amount_paise: num(o.amount_paise),
            created_at: str(o.created_at) ?? "",
          }),
        ),
      },
    },
    top_dishes: arr(s.top_dishes).map(
      (d): DayTopDish => ({
        product_id: str(d.product_id) ?? "",
        name: str(d.name) ?? "Item",
        food_type: (str(d.food_type) as DayTopDish["food_type"]) ?? null,
        quantity: num(d.quantity),
        total_paise: num(d.total_paise),
      }),
    ),
  };
}

/**
 * Money received by mode. Payments by an advance or a credit note are not money
 * received that day: they are listed apart (`settled`) and kept out of the totals,
 * also in a snapshot taken before the database listed them apart.
 */
function paymentsOf(payments: Json): DaySummary["payments"] {
  const all = arr(payments.modes).map(
    (m): DayPaymentMode => ({
      mode: str(m.mode) ?? "other",
      bills_paise: num(m.bills_paise),
      collections_paise: num(m.collections_paise),
      advances_paise: num(m.advances_paise),
      total_paise: num(m.total_paise),
      count: num(m.count),
    }),
  );
  const modes = all.filter((m) => !NO_MONEY_MODES.has(m.mode));
  const old = all.filter((m) => NO_MONEY_MODES.has(m.mode));
  const settled: DaySettledMode[] = [
    ...arr(payments.settled).map((m) => ({ mode: str(m.mode) ?? "other", total_paise: num(m.total_paise), count: num(m.count) })),
    ...old.map((m) => ({ mode: m.mode, total_paise: m.total_paise, count: m.count })),
  ];
  const sum = (pick: (m: DayPaymentMode) => number) => modes.reduce((s, m) => s + pick(m), 0);
  return {
    modes,
    received_paise: sum((m) => m.total_paise),
    bills_paise: sum((m) => m.bills_paise),
    collections_paise: sum((m) => m.collections_paise),
    advances_paise: sum((m) => m.advances_paise),
    settled,
    cheques_in_hand: {
      count: num((payments.cheques_in_hand as Json | undefined)?.count),
      amount_paise: num((payments.cheques_in_hand as Json | undefined)?.amount_paise),
    },
  };
}

// ── The cash drawer ─────────────────────────────────────────────────────────

export type CashStatus = "pending" | "match" | "short" | "over";

export interface CashCheck {
  status: CashStatus;
  /** Counted − expected (0 while nothing is counted). */
  differencePaise: number;
}

/** Compare the counted cash with what the drawer should hold. `counted` null = not counted yet. */
export function cashCheck(expectedPaise: number, countedPaise: number | null): CashCheck {
  if (countedPaise === null || !Number.isFinite(countedPaise)) return { status: "pending", differencePaise: 0 };
  const differencePaise = countedPaise - expectedPaise;
  if (differencePaise === 0) return { status: "match", differencePaise };
  return { status: differencePaise < 0 ? "short" : "over", differencePaise };
}

// ── Changes after a day was closed ──────────────────────────────────────────

export interface SinceCloseChange {
  key: "bills" | "sales" | "cash" | "discounts" | "voids" | "comps" | "cancelled_bills";
  label: string;
  /** Paise when true, a count when false. */
  money: boolean;
  atClose: number;
  now: number;
}

const SINCE_CLOSE: ReadonlyArray<Omit<SinceCloseChange, "atClose" | "now"> & { pick: (s: DaySummary) => number }> = [
  { key: "bills", label: "Bills", money: false, pick: (s) => s.sales.bill_count },
  { key: "sales", label: "Sales", money: true, pick: (s) => s.sales.total_paise },
  { key: "cash", label: "Cash that should be in the drawer", money: true, pick: (s) => s.cash.expected_paise },
  { key: "discounts", label: "Discounts", money: true, pick: (s) => s.discounts.amount_paise },
  { key: "voids", label: "Items cancelled after KOT", money: false, pick: (s) => s.voids.count },
  { key: "comps", label: "Free dishes", money: false, pick: (s) => s.comps.count },
  { key: "cancelled_bills", label: "Bills cancelled", money: false, pick: (s) => s.cancelled_bills.count },
];

/**
 * What differs between a closed day's saved numbers and the same day now: bills made (or
 * offline bills synced) after closing, bills cancelled later, items voided on an order that was
 * still open. None of these are in the night report, so the owner should see them.
 */
export function changesSinceClose(atClose: DaySummary, now: DaySummary): SinceCloseChange[] {
  return SINCE_CLOSE.map(({ pick, ...c }) => ({ ...c, atClose: pick(atClose), now: pick(now) })).filter(
    (c) => c.atClose !== c.now,
  );
}

// ── The date in the URL ─────────────────────────────────────────────────────

/** A real calendar date "YYYY-MM-DD" (rejects 2026-02-30). */
export function isRealDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const d = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === value;
}

/** `?date=` → a day that has started (today at the latest); anything else means today. */
export function resolveCloseDate(param: string | null | undefined, today: string): string {
  const value = (param ?? "").trim();
  if (!isRealDate(value) || value > today) return today;
  return value;
}

const DAY_LABEL = new Intl.DateTimeFormat("en-IN", {
  weekday: "short",
  day: "numeric",
  month: "short",
  year: "numeric",
  timeZone: "UTC",
});

/** "2026-12-08" → "Tue, 8 Dec 2026" (the calendar date as written, whatever the server's clock). */
export function formatDayLabel(date: string): string {
  if (!isRealDate(date)) return date;
  return DAY_LABEL.format(new Date(`${date}T00:00:00Z`));
}

const TIME_LABEL = new Intl.DateTimeFormat("en-IN", {
  hour: "numeric",
  minute: "2-digit",
  hour12: true,
  timeZone: "Asia/Kolkata",
});

/** A timestamp → "11:32 pm" in IST. */
export function formatTimeIST(at: string | null | undefined): string {
  if (!at) return "";
  const d = new Date(at);
  return Number.isNaN(d.getTime()) ? "" : TIME_LABEL.format(d).toLowerCase();
}

// ── Where the night report goes ─────────────────────────────────────────────

/**
 * The same rules as `day_close_send_report()`: the business email (when email is switched on)
 * and, on WhatsApp (when it is on), the number for reports, else the business phone when it is
 * an Indian mobile number.
 */
export function reportRecipients(business: {
  email: string | null;
  phone: string | null;
  report_whatsapp?: string | null;
  notify_email_enabled: boolean;
  notify_whatsapp_enabled: boolean;
}): { email: string | null; whatsapp: string | null } {
  const email = business.email?.trim().toLowerCase() || null;
  return {
    email: business.notify_email_enabled && email ? email : null,
    whatsapp: business.notify_whatsapp_enabled ? normaliseMobile(business.report_whatsapp) ?? normaliseMobile(business.phone) : null,
  };
}
