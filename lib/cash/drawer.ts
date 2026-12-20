/**
 * Cash drawer: the pure parts (no database). The database works out expected cash
 * from `drawer_cash_entries()` (supabase/migrations/20261219060100_controls_cash.sql);
 * this file names its sources, counts notes and words the difference.
 */

/** Notes and coins counted at the drawer, biggest first. */
export const DENOMINATIONS = [500, 200, 100, 50, 20, 10, 5, 2, 1] as const;
export type Denomination = (typeof DENOMINATIONS)[number];

/** {"500": 4, "200": 2} — what the database stores. Blank and zero counts are left out. */
export type NoteCounts = Partial<Record<`${Denomination}`, number>>;

/** Total of a note count, in paise. */
export function countTotalPaise(counts: NoteCounts): number {
  let total = 0;
  for (const d of DENOMINATIONS) {
    const n = counts[`${d}`] ?? 0;
    if (Number.isFinite(n) && n > 0) total += d * 100 * Math.floor(n);
  }
  return total;
}

/** A count typed in a box: whole and not negative, else null. */
export function parseCount(text: string): number | null {
  const t = text.trim();
  if (t === "") return 0;
  if (!/^\d{1,7}$/.test(t)) return null;
  return Number(t);
}

/** Keep only real counts (what the server accepts). */
export function cleanCounts(counts: NoteCounts): NoteCounts {
  const out: NoteCounts = {};
  for (const d of DENOMINATIONS) {
    const n = counts[`${d}`];
    if (n && n > 0) out[`${d}`] = Math.floor(n);
  }
  return out;
}

/** Where cash came from or went to, in a shopkeeper's words. */
export const SOURCE_LABELS: Record<string, string> = {
  cash_sale: "Cash sales",
  cash_collection: "Cash collected on old bills",
  cash_refund: "Cash refunds (returns)",
  bill_cancelled: "Bills cancelled after cash was taken",
  mode_fix: "Payment mode fixed",
  paid_out: "Paid out",
  pickup: "Taken out (owner / bank)",
  cash_in: "Cash put in",
  // Sources other features add (see drawer_cash_entries):
  khata_receipt: "Khata payments in cash",
  advance_receipt: "Advances in cash",
  refund_voucher: "Advance refunds in cash",
  store_credit_refund: "Store credit paid out",
  cash_tip: "Tips in cash",
  supplier_payment: "Paid to suppliers",
  gift_voucher: "Gift vouchers sold for cash",
  rider_difference: "Rider hand-overs: cash short / extra",
  rider_float: "Float handed to riders",
  rider_float_back: "Float brought back by riders",
  excess_refund: "Late payments given back in cash",
};

/** Money going out, by kind (drawer_modes "out"). */
export const OUT_KIND_WORDS: Record<string, string> = {
  refund: "Refunds on returns",
  advance_refund: "Advances given back",
  supplier: "Paid to suppliers",
  paid_out: "Paid out of the drawer",
  late_payment_refund: "Late payments given back",
};

/** Where a drawer line opens: its bill, khata receipt or advance voucher. */
export function entryHref(entry: { source: string; ref_id: string; invoice_id: string | null }): string | null {
  if (entry.source === "khata_receipt") return `/app/khata/receipts/${entry.ref_id}`;
  if (entry.source === "advance_receipt" || entry.source === "refund_voucher") return `/app/preorders/vouchers/${entry.ref_id}/print`;
  if (entry.source === "supplier_payment") return "/app/vendors/dues";
  if (entry.source === "gift_voucher") return `/app/trade/vouchers/${entry.ref_id}`;
  if (entry.source === "rider_difference" || entry.source === "rider_float_back") return "/app/orders/riders";
  return entry.invoice_id ? `/app/sales/${entry.invoice_id}` : null;
}

export function sourceLabel(source: string): string {
  return SOURCE_LABELS[source] ?? source.replace(/_/g, " ").replace(/^\w/, (c) => c.toUpperCase());
}

/** Paid-out reasons offered as one tap. */
export const PAID_OUT_CATEGORIES = ["Milk", "Vegetables", "Supplier", "Porter / transport", "Staff advance", "Repairs", "Cleaning", "Other"] as const;
export const PICKUP_CATEGORIES = ["Owner", "Bank deposit"] as const;

export type VarianceStatus = "match" | "short" | "over";

export interface Variance {
  status: VarianceStatus;
  differencePaise: number;
  /** "Short by ₹340", "Over by ₹20", "Cash matches". */
  text: string;
}

/** Counted minus expected, in words. */
export function variance(expectedPaise: number, countedPaise: number, format: (paise: number) => string): Variance {
  const differencePaise = countedPaise - expectedPaise;
  if (differencePaise === 0) return { status: "match", differencePaise, text: "Cash matches" };
  const amount = format(Math.abs(differencePaise));
  return differencePaise < 0
    ? { status: "short", differencePaise, text: `Short by ${amount}` }
    : { status: "over", differencePaise, text: `Over by ${amount}` };
}

/** A reason is needed when the difference (either way) is above the business's threshold. */
export function needsReason(differencePaise: number, thresholdPaise: number): boolean {
  return Math.abs(differencePaise) > Math.max(0, thresholdPaise);
}

/** What to leave in the drawer for tomorrow: today's opening float, never more than what was counted. */
export function suggestedClosingFloat(openingFloatPaise: number, countedPaise: number | null): number {
  if (countedPaise === null) return Math.max(0, openingFloatPaise);
  return Math.max(0, Math.min(openingFloatPaise, countedPaise));
}

export const PAYMENT_MODE_WORDS: Record<string, string> = {
  cash: "Cash",
  upi: "UPI",
  card: "Card",
  bank_transfer: "Bank transfer",
  cheque: "Cheque",
  credit: "Tab",
  // Paid with money taken earlier (or by someone else later): no money came in for these
  // that day (drawer_modes "settled").
  advance: "Advance paid earlier",
  store_credit: "Credit note",
  exchange: "Old item in exchange",
  finance: "Finance (EMI)",
  bank_offer: "Bank offer",
  voucher: "Gift voucher",
  // An app / marketplace order: the app pays it in its payout.
  channel: "Paid on the app",
};
