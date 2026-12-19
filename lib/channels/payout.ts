/**
 * Checking an app's payout against our own orders. Pure functions, unit tested.
 *
 *   expected net = statement order value + compensation
 *                − (commission + GST on it + gateway fee + GST on it + ads + GST on it
 *                   + TDS 194-O + TCS + refunds / penalties + other)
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
}

export const PAYOUT_DEDUCTIONS = [
  { key: "commission_paise", label: "Commission" },
  { key: "commission_gst_paise", label: "GST on commission" },
  { key: "pg_fee_paise", label: "Payment gateway fee" },
  { key: "pg_fee_gst_paise", label: "GST on gateway fee" },
  { key: "ads_paise", label: "Ads" },
  { key: "ads_gst_paise", label: "GST on ads" },
  { key: "tds_paise", label: "TDS (194-O)" },
  { key: "tcs_paise", label: "TCS" },
  { key: "refunds_paise", label: "Refunds and penalties" },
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
};

export function totalDeductions(p: PayoutAmounts): number {
  return PAYOUT_DEDUCTIONS.reduce((sum, d) => sum + (p[d.key] || 0), 0);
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

export type MatchStatus = "matched" | "amount_differs" | "missing_in_statement" | "not_ours" | "cancelled";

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
    if (amount === undefined) status = order.status === "cancelled" ? "cancelled" : "missing_in_statement";
    else status = amount === ours ? "matched" : order.status === "cancelled" ? "cancelled" : "amount_differs";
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
  /** Our bills for the period (settled orders). */
  oursPaise: number;
  /** Expected compensation on cancelled orders. */
  compensationPaise: number;
}

export function summariseMatch(rows: readonly MatchRow[]): MatchSummary {
  const s: MatchSummary = { matched: 0, differs: 0, missing: 0, notOurs: 0, cancelled: 0, oursPaise: 0, compensationPaise: 0 };
  for (const r of rows) {
    if (r.status === "matched") s.matched += 1;
    else if (r.status === "amount_differs") s.differs += 1;
    else if (r.status === "missing_in_statement") s.missing += 1;
    else if (r.status === "not_ours") s.notOurs += 1;
    else s.cancelled += 1;
    if (r.order?.status === "settled") s.oursPaise += r.order.total_paise;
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
};
