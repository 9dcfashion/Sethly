/**
 * Checking an app's payout against our own orders. Pure functions, unit tested.
 *
 *   expected net = statement order value + compensation
 *                − (commission + GST on it + gateway fee + GST on it + ads + GST on it
 *                   + shipping + GST on it + penalties + GST on them
 *                   + TDS 194-O + TCS + refunds + other)
 *   difference   = what reached the bank − expected net
 *
 * Order by order: a statement line is matched to our order by the app's order
 * number; missing orders, extra orders and different amounts are listed.
 */
import { rupeesToPaise } from "@/lib/money";
import type { PayoutOrder } from "./types";

export interface PayoutAmounts {
  orders_gross_paise: number;
  commission_paise: number;
  commission_gst_paise: number;
  pg_fee_paise: number;
  pg_fee_gst_paise: number;
  ads_paise: number;
  ads_gst_paise: number;
  tds_paise: number;
  tcs_paise: number;
  refunds_paise: number;
  other_deductions_paise: number;
  compensation_paise: number;
  net_paid_paise: number;
  /** Shipping / delivery the app charged (marketplaces), and its GST. Optional: older payouts have none. */
  shipping_paise?: number;
  shipping_gst_paise?: number;
  /** Penalties (an order the shop rejected), and their GST. */
  penalty_paise?: number;
  penalty_gst_paise?: number;
}

export const PAYOUT_DEDUCTIONS = [
  { key: "commission_paise", label: "Commission" },
  { key: "commission_gst_paise", label: "GST on commission" },
  { key: "pg_fee_paise", label: "Payment gateway fee" },
  { key: "pg_fee_gst_paise", label: "GST on gateway fee" },
  { key: "ads_paise", label: "Ads" },
  { key: "ads_gst_paise", label: "GST on ads" },
  { key: "shipping_paise", label: "Shipping / delivery" },
  { key: "shipping_gst_paise", label: "GST on shipping" },
  { key: "penalty_paise", label: "Penalties" },
  { key: "penalty_gst_paise", label: "GST on penalties" },
  { key: "tds_paise", label: "TDS (194-O)" },
  { key: "tcs_paise", label: "TCS (GST)" },
  { key: "refunds_paise", label: "Refunds taken back" },
  { key: "other_deductions_paise", label: "Other deductions" },
] as const satisfies ReadonlyArray<{ key: keyof PayoutAmounts; label: string }>;

export const EMPTY_PAYOUT: PayoutAmounts = {
  orders_gross_paise: 0,
  commission_paise: 0,
  commission_gst_paise: 0,
  pg_fee_paise: 0,
  pg_fee_gst_paise: 0,
  ads_paise: 0,
  ads_gst_paise: 0,
  tds_paise: 0,
  tcs_paise: 0,
  refunds_paise: 0,
  other_deductions_paise: 0,
  compensation_paise: 0,
  net_paid_paise: 0,
  shipping_paise: 0,
  shipping_gst_paise: 0,
  penalty_paise: 0,
  penalty_gst_paise: 0,
};

export function totalDeductions(p: PayoutAmounts): number {
  return PAYOUT_DEDUCTIONS.reduce((sum, d) => sum + (p[d.key] || 0), 0);
}

/** The app's fees on a payout (commission, gateway, ads, shipping, penalties) and the GST on them. */
export function payoutFees(p: PayoutAmounts): { feesPaise: number; gstPaise: number } {
  return {
    feesPaise: p.commission_paise + p.pg_fee_paise + p.ads_paise + (p.shipping_paise ?? 0) + (p.penalty_paise ?? 0),
    gstPaise: p.commission_gst_paise + p.pg_fee_gst_paise + p.ads_gst_paise + (p.shipping_gst_paise ?? 0) + (p.penalty_gst_paise ?? 0),
  };
}

/** What reached the bank as a share of the statement's order value ("71.45 %"), or null. */
export function receivedShare(p: PayoutAmounts): number | null {
  if (p.orders_gross_paise <= 0) return null;
  return Math.round((p.net_paid_paise * 10000) / p.orders_gross_paise) / 100;
}

/** What the app should have paid, from its own statement. */
export function expectedNet(p: PayoutAmounts): number {
  return p.orders_gross_paise + p.compensation_paise - totalDeductions(p);
}

/** Received − expected (negative: the app paid less than its statement says). */
export function payoutDifference(p: PayoutAmounts): number {
  return p.net_paid_paise - expectedNet(p);
}

/**
 * A first guess at the deductions from the commission % (GST 18% on fees,
 * TDS 0.1% of the order value), for an owner who only has the bank credit.
 */
export function estimateDeductions(grossPaise: number, commissionPercent: number): Pick<PayoutAmounts, "commission_paise" | "commission_gst_paise" | "tds_paise"> {
  const commission = Math.round((grossPaise * commissionPercent) / 100);
  return {
    commission_paise: commission,
    commission_gst_paise: Math.round(commission * 0.18),
    tds_paise: Math.round(grossPaise / 1000),
  };
}

/**
 * The same guess with the channel's own rates: commission % of the order value, 18 % GST on
 * it, TDS (194-O) and TCS (section 52, marketplaces) on the value before GST. For food under
 * 9(5) the bill has no GST, so the value before GST is the order value.
 */
export function estimatePayout(args: {
  ordersPaise: number;
  /** Value before GST of our bills for the period; the order value when unknown. */
  taxablePaise?: number | null;
  commissionPercent: number;
  tdsPercent: number;
  tcsPercent: number;
}): Pick<PayoutAmounts, "commission_paise" | "commission_gst_paise" | "tds_paise" | "tcs_paise"> {
  const base = args.taxablePaise ?? args.ordersPaise;
  const commission = Math.round((args.ordersPaise * args.commissionPercent) / 100);
  return {
    commission_paise: commission,
    commission_gst_paise: Math.round(commission * 0.18),
    tds_paise: Math.round((base * args.tdsPercent) / 100),
    tcs_paise: Math.round((base * args.tcsPercent) / 100),
  };
}

export interface StatementLine {
  ref: string;
  amountPaise: number;
}

/**
 * Lines pasted from the app's statement (CSV, a spreadsheet or plain text):
 * the first word with a digit is the order number, the last number on the line
 * is the amount ("123456789, 2 Mar, ₹1,234.50"). Lines without both are skipped.
 */
export function parseStatementLines(text: string): { lines: StatementLine[]; skipped: number } {
  const lines: StatementLine[] = [];
  let skipped = 0;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const cells = splitCells(line);
    const refCell = cells.find((c) => /^[A-Za-z0-9#/_-]*\d[A-Za-z0-9#/_-]*$/.test(c) && c.replace(/\D/g, "").length >= 3);
    const amountCell = [...cells].reverse().find((c) => c !== refCell && /^-?₹?\s*-?[\d,]+(\.\d{1,2})?$/.test(c));
    const amount = amountCell ? parseAmount(amountCell) : null;
    if (!refCell || amount === null) {
      skipped += 1;
      continue;
    }
    lines.push({ ref: refCell.replace(/^#/, ""), amountPaise: amount });
  }
  return { lines, skipped };
}

/**
 * Cells of one pasted line. From a spreadsheet the cells are split by tabs, so a
 * comma is a digit group ("1,009.00"); otherwise ";" or "|", else CSV (quotes
 * keep "1,009.00" whole). Two or more spaces also split.
 */
function splitCells(line: string): string[] {
  let cells: string[];
  if (line.includes("\t")) cells = line.split("\t");
  else if (/[;|]/.test(line)) cells = line.split(/[;|]/);
  else cells = line.match(/"[^"]*"|[^,]+/g) ?? [];
  return cells
    .flatMap((c) => c.split(/\s{2,}/))
    .map((c) => c.trim().replace(/^"|"$/g, "").trim())
    .filter(Boolean);
}

function parseAmount(cell: string): number | null {
  const negative = cell.includes("-");
  const paise = rupeesToPaise(cell.replace(/[₹,\s-]/g, ""));
  if (paise === null) return null;
  return negative ? -paise : paise;
}

export type MatchStatus = "matched" | "amount_differs" | "missing_in_statement" | "not_ours" | "cancelled" | "refunded";

export interface MatchRow {
  ref: string;
  status: MatchStatus;
  order: PayoutOrder | null;
  /** Our bill (or expected compensation for a cancelled order). */
  oursPaise: number;
  /** The statement's amount (summed when the app lists an order twice). */
  theirsPaise: number | null;
}

/**
 * Our orders against the statement lines. Statement amounts are what the app
 * counts as the order value: compare them with our bills (same price list).
 */
export function matchPayout(orders: readonly PayoutOrder[], statement: readonly StatementLine[]): MatchRow[] {
  const theirs = new Map<string, number>();
  for (const line of statement) theirs.set(normaliseRef(line.ref), (theirs.get(normaliseRef(line.ref)) ?? 0) + line.amountPaise);
  const rows: MatchRow[] = [];
  const seen = new Set<string>();
  for (const order of orders) {
    const ref = order.channel_order_ref ? normaliseRef(order.channel_order_ref) : "";
    const amount = ref ? theirs.get(ref) : undefined;
    if (ref) seen.add(ref);
    const ours = order.status === "cancelled" ? order.expected_compensation_paise : order.total_paise;
    let status: MatchStatus;
    if (amount === undefined) status = order.status === "settled" ? "missing_in_statement" : order.status;
    else if (amount === ours) status = "matched";
    // A refunded order the app still lists at its value, or a cancelled one: not a difference to chase.
    else status = order.status === "settled" ? "amount_differs" : order.status;
    rows.push({ ref: order.channel_order_ref ?? `#${order.order_no}`, status, order, oursPaise: ours, theirsPaise: amount ?? null });
  }
  for (const [ref, amount] of theirs) {
    if (seen.has(ref)) continue;
    rows.push({ ref, status: "not_ours", order: null, oursPaise: 0, theirsPaise: amount });
  }
  return rows;
}

function normaliseRef(ref: string): string {
  return ref.replace(/\s/g, "").replace(/^#/, "").toUpperCase();
}

export interface MatchSummary {
  matched: number;
  differs: number;
  missing: number;
  notOurs: number;
  cancelled: number;
  refunded: number;
  /** Our bills for the period (settled orders). */
  oursPaise: number;
  /** Expected compensation on cancelled orders. */
  compensationPaise: number;
}

export function summariseMatch(rows: readonly MatchRow[]): MatchSummary {
  const s: MatchSummary = { matched: 0, differs: 0, missing: 0, notOurs: 0, cancelled: 0, refunded: 0, oursPaise: 0, compensationPaise: 0 };
  for (const r of rows) {
    if (r.status === "matched") s.matched += 1;
    else if (r.status === "amount_differs") s.differs += 1;
    else if (r.status === "missing_in_statement") s.missing += 1;
    else if (r.status === "not_ours") s.notOurs += 1;
    else if (r.status === "refunded") s.refunded += 1;
    else s.cancelled += 1;
    // Our bills net of credit notes (a refunded order counts 0, a part refund its rest).
    if (r.order && r.order.status !== "cancelled") s.oursPaise += r.order.total_paise;
    if (r.order?.status === "cancelled") s.compensationPaise += r.order.expected_compensation_paise;
  }
  return s;
}

export const MATCH_LABELS: Record<MatchStatus, string> = {
  matched: "Matches",
  amount_differs: "Amount differs",
  missing_in_statement: "Not in their statement",
  not_ours: "Not in our orders",
  cancelled: "Cancelled",
  refunded: "Refunded by the app",
};

/** One-tap fixes offered on a row of the payout check. */
export type MatchFix = "entered_twice" | "refunded_by_app" | "add_order";

/**
 * Ours but not in their statement: entered twice (cancel it) or refunded by the app
 * (credit note, nothing paid out). Theirs but not ours: add the order.
 */
export function matchFixes(row: MatchRow): MatchFix[] {
  if (row.status === "not_ours") return ["add_order"];
  if ((row.status === "missing_in_statement" || row.status === "amount_differs") && row.order?.invoice_id && row.order.total_paise > 0) {
    return row.status === "missing_in_statement" ? ["entered_twice", "refunded_by_app"] : ["refunded_by_app"];
  }
  return [];
}
