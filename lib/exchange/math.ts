/**
 * Return and exchange maths. Pure functions only, unit tested.
 *
 * Mirrors post_exchange (supabase/migrations/20261219030100_exchange.sql) to the
 * paisa, so the screen shows the exact credit note and the exact "Customer pays
 * ₹X" / "Give back ₹Y" before anything is saved. The database is still the
 * authority: if the two ever disagree, the save is refused with the right figure.
 *
 * The value of a returned item is what the customer actually paid for it: the
 * bill's line already has bill discounts and offers spread over it, so a part of
 * a line gets its share of the line total (1 of "3 T-shirts for ₹1,598" is
 * ₹532.67), and the last unit gets exactly what is left.
 */
import { Decimal, roundPaise, type Paise } from "@/lib/money";

export const RETURN_REASONS = ["size", "defect", "changed_mind", "wrong_item", "other"] as const;
export type ReturnReason = (typeof RETURN_REASONS)[number];

export const RETURN_REASON_LABELS: Record<ReturnReason, string> = {
  size: "Size",
  defect: "Defective",
  changed_mind: "Changed mind",
  wrong_item: "Wrong item",
  other: "Other",
};

export const REFUND_MODES = ["cash", "upi", "card", "bank_transfer"] as const;
export type RefundMode = (typeof REFUND_MODES)[number];

export interface TaxParts {
  taxablePaise: Paise;
  cgstPaise: Paise;
  sgstPaise: Paise;
  igstPaise: Paise;
  cessPaise: Paise;
}

/** One line of the original bill, with what has already been returned against it. */
export interface BillLine extends TaxParts {
  id: string;
  /** Decimal string, up to 3 places. */
  quantity: string;
  totalPaise: Paise;
  returned: TaxParts & { quantity: string };
  /**
   * How the bill line was priced (return_bill sends them). With them, part of a line is
   * worked out like an invoice line, as the database does (credit_line_split).
   */
  gstRate?: number;
  cessRate?: number;
  priceIncludesTax?: boolean;
  /** Price drops (value-only credit notes) already given on this line: not given again. */
  valueCredited?: TaxParts | null;
}

export interface ReturnShare extends TaxParts {
  totalPaise: Paise;
}

const ZERO: TaxParts = { taxablePaise: 0, cgstPaise: 0, sgstPaise: 0, igstPaise: 0, cessPaise: 0 };

/** Quantity of a line that can still come back. Never negative. */
export function remainingQuantity(line: Pick<BillLine, "quantity" | "returned">): Decimal {
  return Decimal.max(new Decimal(line.quantity).minus(line.returned.quantity), 0);
}

/**
 * What `quantity` of this line is worth back, tax split as on the bill.
 * Throws when more than what is left is asked for.
 */
export function returnShare(line: BillLine, quantity: Decimal.Value): ReturnShare {
  const qty = new Decimal(quantity).toDecimalPlaces(3);
  if (qty.lessThanOrEqualTo(0)) return { ...ZERO, totalPaise: 0 };
  const remaining = remainingQuantity(line);
  if (qty.greaterThan(remaining)) throw new Error(`Only ${remaining.toString()} can still be returned`);
  if (line.priceIncludesTax !== undefined) return lineCredit(line, qty, remaining);
  const sold = new Decimal(line.quantity);

  const left = {
    taxablePaise: line.taxablePaise - line.returned.taxablePaise,
    cgstPaise: line.cgstPaise - line.returned.cgstPaise,
    sgstPaise: line.sgstPaise - line.returned.sgstPaise,
    igstPaise: line.igstPaise - line.returned.igstPaise,
    cessPaise: line.cessPaise - line.returned.cessPaise,
  };
  let parts: TaxParts;
  if (qty.equals(remaining)) {
    parts = left;
  } else {
    const share = (paise: Paise) => roundPaise(new Decimal(paise).times(qty).dividedBy(sold));
    const totalShare = share(line.totalPaise);
    const taxablePaise = Math.min(share(line.taxablePaise), left.taxablePaise);
    const cessPaise = Math.min(share(line.cessPaise), left.cessPaise);
    const gst = Math.max(totalShare - taxablePaise - cessPaise, 0);
    if (line.igstPaise > 0) {
      parts = { taxablePaise, cessPaise, igstPaise: Math.min(gst, left.igstPaise), cgstPaise: 0, sgstPaise: 0 };
    } else {
      const half = Math.floor(gst / 2);
      parts = {
        taxablePaise,
        cessPaise,
        igstPaise: 0,
        cgstPaise: Math.min(half, left.cgstPaise),
        sgstPaise: Math.min(gst - half, left.sgstPaise),
      };
    }
  }
  return { ...parts, totalPaise: parts.taxablePaise + parts.cgstPaise + parts.sgstPaise + parts.igstPaise + parts.cessPaise };
}

const withTotal = (p: TaxParts): ReturnShare => ({
  ...p,
  totalPaise: p.taxablePaise + p.cgstPaise + p.sgstPaise + p.igstPaise + p.cessPaise,
});

/**
 * Mirrors return_line_credit (supabase/migrations/20261221090000): all that is left for the
 * last pieces, otherwise part of the line worked out like an invoice line (credit_line_split,
 * CGST = SGST). After a price drop on the line, what is left of it is shared over the pieces
 * not yet returned.
 */
function lineCredit(line: BillLine, qty: Decimal, remaining: Decimal): ReturnShare {
  let base = line;
  let prev: TaxParts = line.returned;
  const v = line.valueCredited;
  if (v && v.taxablePaise + v.cgstPaise + v.sgstPaise + v.igstPaise + v.cessPaise > 0) {
    const left = (pick: (p: TaxParts) => Paise) => Math.max(pick(line) - pick(line.returned) - pick(v), 0);
    const parts: TaxParts = {
      taxablePaise: left((p) => p.taxablePaise),
      cgstPaise: left((p) => p.cgstPaise),
      sgstPaise: left((p) => p.sgstPaise),
      igstPaise: left((p) => p.igstPaise),
      cessPaise: left((p) => p.cessPaise),
    };
    base = { ...line, ...parts, quantity: remaining.toString(), totalPaise: withTotal(parts).totalPaise };
    prev = ZERO;
  }
  const leftOf = (pick: (p: TaxParts) => Paise) => pick(base) - pick(prev);
  if (qty.greaterThanOrEqualTo(remaining)) {
    return withTotal({
      taxablePaise: leftOf((p) => p.taxablePaise),
      cgstPaise: leftOf((p) => p.cgstPaise),
      sgstPaise: leftOf((p) => p.sgstPaise),
      igstPaise: leftOf((p) => p.igstPaise),
      cessPaise: leftOf((p) => p.cessPaise),
    });
  }
  // credit_line_split
  const sold = new Decimal(base.quantity);
  const rate = new Decimal(base.gstRate ?? 0);
  const cessRate = new Decimal(base.cessRate ?? 0);
  const inter = base.igstPaise > 0;
  const p: TaxParts = { ...ZERO };
  if (base.cgstPaise + base.sgstPaise + base.igstPaise + base.cessPaise === 0) {
    p.taxablePaise = roundPaise(new Decimal(base.totalPaise).times(qty).dividedBy(sold));
  } else if (base.priceIncludesTax) {
    const value = roundPaise(new Decimal(base.totalPaise).times(qty).dividedBy(sold));
    const div = new Decimal(1).plus(rate.plus(cessRate).dividedBy(100));
    p.cessPaise = roundPaise(new Decimal(value).times(cessRate).dividedBy(100).dividedBy(div));
    if (inter) {
      p.igstPaise = roundPaise(new Decimal(value).times(rate).dividedBy(100).dividedBy(div));
    } else {
      const half = roundPaise(new Decimal(value).times(rate).dividedBy(200).dividedBy(div));
      p.cgstPaise = half;
      p.sgstPaise = half;
    }
    p.taxablePaise = value - p.cgstPaise - p.sgstPaise - p.igstPaise - p.cessPaise;
  } else {
    p.taxablePaise = roundPaise(new Decimal(base.taxablePaise).times(qty).dividedBy(sold));
    p.cessPaise = roundPaise(new Decimal(p.taxablePaise).times(cessRate).dividedBy(100));
    if (inter) {
      p.igstPaise = roundPaise(new Decimal(p.taxablePaise).times(rate).dividedBy(100));
    } else {
      const half = roundPaise(new Decimal(p.taxablePaise).times(rate).dividedBy(200));
      p.cgstPaise = half;
      p.sgstPaise = half;
    }
  }
  // Never more than what is still left on the line.
  const cap = (x: Paise, pick: (t: TaxParts) => Paise) => Math.max(Math.min(x, leftOf(pick)), 0);
  return withTotal({
    taxablePaise: cap(p.taxablePaise, (t) => t.taxablePaise),
    cgstPaise: cap(p.cgstPaise, (t) => t.cgstPaise),
    sgstPaise: cap(p.sgstPaise, (t) => t.sgstPaise),
    igstPaise: cap(p.igstPaise, (t) => t.igstPaise),
    cessPaise: cap(p.cessPaise, (t) => t.cessPaise),
  });
}

/** Price per unit actually paid on a line (line total ÷ quantity), for "₹532.67 each". */
export function paidEach(line: Pick<BillLine, "quantity" | "totalPaise">): Paise {
  const qty = new Decimal(line.quantity);
  return qty.isZero() ? 0 : roundPaise(new Decimal(line.totalPaise).dividedBy(qty));
}

export interface ReturnPick {
  lineId: string;
  quantity: Decimal.Value;
}

export interface CreditNoteCalc extends TaxParts {
  lines: Array<ReturnShare & { lineId: string; quantity: string }>;
  /** Sum of the lines before round-off. */
  subtotalPaise: Paise;
  roundOffPaise: Paise;
  totalPaise: Paise;
  /** True when this note returns everything still left on the bill. */
  fullyReturned: boolean;
}

/**
 * The credit note for the picked lines. The last return of a bill gives back the
 * bill's own round-off (minus what earlier notes already gave back), so the
 * customer gets exactly what they paid; any other return is rounded to the rupee
 * like a bill (when the business rounds off).
 */
export function creditNoteFor(
  bill: { lines: BillLine[]; roundOffPaise: Paise; returnedRoundOffPaise: Paise },
  picks: ReturnPick[],
  opts: { roundOff: boolean },
): CreditNoteCalc {
  const byId = new Map(bill.lines.map((l) => [l.id, l]));
  const taken = new Map<string, Decimal>();
  const lines: CreditNoteCalc["lines"] = [];
  for (const pick of picks) {
    const qty = new Decimal(pick.quantity).toDecimalPlaces(3);
    if (qty.lessThanOrEqualTo(0)) continue;
    const line = byId.get(pick.lineId);
    if (!line) throw new Error("Item does not belong to this bill");
    if (taken.has(line.id)) throw new Error("The same line was listed twice");
    taken.set(line.id, qty);
    lines.push({ lineId: line.id, quantity: qty.toString(), ...returnShare(line, qty) });
  }

  const sum = (pick: (l: ReturnShare) => Paise) => lines.reduce((acc, l) => acc + pick(l), 0);
  const parts: TaxParts = {
    taxablePaise: sum((l) => l.taxablePaise),
    cgstPaise: sum((l) => l.cgstPaise),
    sgstPaise: sum((l) => l.sgstPaise),
    igstPaise: sum((l) => l.igstPaise),
    cessPaise: sum((l) => l.cessPaise),
  };
  const subtotalPaise = sum((l) => l.totalPaise);
  const fullyReturned =
    lines.length > 0 && bill.lines.every((l) => remainingQuantity(l).minus(taken.get(l.id) ?? 0).lessThanOrEqualTo(0));

  let roundOffPaise = 0;
  if (lines.length > 0) {
    if (fullyReturned) roundOffPaise = bill.roundOffPaise - bill.returnedRoundOffPaise;
    else if (opts.roundOff) roundOffPaise = roundPaise(new Decimal(subtotalPaise).dividedBy(100)) * 100 - subtotalPaise;
  }
  let totalPaise = subtotalPaise + roundOffPaise;
  if (totalPaise < 0) {
    roundOffPaise -= totalPaise;
    totalPaise = 0;
  }
  return { lines, ...parts, subtotalPaise, roundOffPaise, totalPaise, fullyReturned };
}

export interface Settlement {
  /** Credit that reduces what the customer still owes on the old bill (khata). */
  setAgainstDuePaise: Paise;
  /** Credit that pays for the new items ("Paid by credit note"). */
  appliedPaise: Paise;
  /** What the customer pays now, on top of the credit. */
  customerPaysPaise: Paise;
  /** Money given back to the customer (cash, UPI …). */
  giveBackPaise: Paise;
  /** Left on the credit note as store credit for a later bill. */
  keptPaise: Paise;
}

/**
 * Where the credit goes: what is still owed on that bill first, then the new
 * items, then back to the customer (refundMode) or kept as store credit (null).
 */
export function settleExchange(args: {
  returnPaise: Paise;
  amountDuePaise: Paise;
  /** Total of the new bill; 0 when nothing new is taken. */
  newBillPaise: Paise;
  refundMode: RefundMode | null;
}): Settlement {
  const setAgainstDuePaise = Math.min(Math.max(args.amountDuePaise, 0), args.returnPaise);
  const available = args.returnPaise - setAgainstDuePaise;
  const appliedPaise = Math.min(available, Math.max(args.newBillPaise, 0));
  const left = available - appliedPaise;
  return {
    setAgainstDuePaise,
    appliedPaise,
    customerPaysPaise: Math.max(args.newBillPaise, 0) - appliedPaise,
    giveBackPaise: args.refundMode ? left : 0,
    keptPaise: args.refundMode ? 0 : left,
  };
}

/** Whole days between two IST dates ("2026-12-13" → "2026-12-19" = 6). */
export function daysBetween(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);
}

/** Null when inside the window (or there is none); otherwise the plain-English warning. */
export function windowWarning(daysSinceSale: number, windowDays: number | null): string | null {
  if (windowDays === null || daysSinceSale <= windowDays) return null;
  const ago = daysSinceSale === 1 ? "yesterday" : `${daysSinceSale} days ago`;
  const within = windowDays === 0 ? "on the day of purchase only" : `within ${windowDays} ${windowDays === 1 ? "day" : "days"}`;
  return `Bought ${ago}. Returns are accepted ${within}.`;
}

/** Effective return window for a business: null = any age. Same rule as public.return_window_of. */
export function returnWindowOf(b: { return_window_days?: number | null; return_window_on?: boolean | null; business_type?: string | null }): number | null {
  const on = b.return_window_on ?? b.business_type !== "restaurant";
  return on ? (b.return_window_days ?? 7) : null;
}

// ── How the money goes back: store credit first, the rest one money way ─────

/** A way money goes back: one of the refund modes, or as store credit. */
export type GiveBackWay = RefundMode | "store_credit";

export const GIVE_BACK_LABELS: Record<GiveBackWay, string> = {
  cash: "Cash",
  upi: "UPI",
  card: "Card",
  bank_transfer: "Bank transfer",
  store_credit: "Store credit",
};

/**
 * Store credit that must come back as store credit on this return: what the bill
 * was paid with in store credit, less what earlier returns already gave back as
 * credit, capped at what is coming back (after what was owed), less what already
 * pays for new items. Same rule as post_exchange (hint store_credit_first).
 */
export function storeCreditToRestore(args: {
  storeCreditPaidPaise: Paise;
  storeCreditBackPaise: Paise;
  /** Credit after what was owed on the bill: return total − set against due. */
  availablePaise: Paise;
  appliedPaise: Paise;
}): Paise {
  const due = Math.max(args.storeCreditPaidPaise - args.storeCreditBackPaise, 0);
  return Math.max(Math.min(due, Math.max(args.availablePaise, 0)) - Math.max(args.appliedPaise, 0), 0);
}

/** The money way the bill was paid most by (card back to card, UPI to UPI); cash when none. */
export function defaultRefundMode(payments: ReadonlyArray<{ mode: string; amountPaise: Paise }>): RefundMode {
  let best: { mode: RefundMode; amountPaise: Paise } | null = null;
  for (const p of payments) {
    if (!(REFUND_MODES as readonly string[]).includes(p.mode)) continue;
    if (!best || p.amountPaise > best.amountPaise) best = { mode: p.mode as RefundMode, amountPaise: p.amountPaise };
  }
  return best?.mode ?? "cash";
}

export interface RefundSplit {
  storeCreditPaise: Paise;
  moneyPaise: Paise;
  /** Null when nothing goes back as money. */
  moneyMode: RefundMode | null;
}

/**
 * What goes back how. `way` is the main choice on the screen; `storeCreditPaise`
 * the part typed as store credit (null = the default: what must be restored).
 * Everything as store credit when the way is store credit.
 */
export function splitGiveBack(args: {
  leftPaise: Paise;
  way: GiveBackWay;
  restorePaise: Paise;
  storeCreditPaise: Paise | null;
}): RefundSplit {
  const left = Math.max(args.leftPaise, 0);
  if (args.way === "store_credit") return { storeCreditPaise: left, moneyPaise: 0, moneyMode: null };
  const wanted = args.storeCreditPaise ?? args.restorePaise;
  const storeCreditPaise = Math.min(Math.max(wanted, 0), left);
  const moneyPaise = left - storeCreditPaise;
  return { storeCreditPaise, moneyPaise, moneyMode: moneyPaise > 0 ? args.way : null };
}

/** The `refunds` list post_exchange takes (zero parts left out). */
export function refundEntries(split: RefundSplit, reference = ""): Array<{ mode: GiveBackWay; amount_paise: Paise; reference: string | null }> {
  const out: Array<{ mode: GiveBackWay; amount_paise: Paise; reference: string | null }> = [];
  if (split.storeCreditPaise > 0) out.push({ mode: "store_credit", amount_paise: split.storeCreditPaise, reference: null });
  if (split.moneyPaise > 0 && split.moneyMode) out.push({ mode: split.moneyMode, amount_paise: split.moneyPaise, reference: reference.trim() || null });
  return out;
}

/** Cash going back above the person's limit (null limit = none). */
export function cashOverLimit(split: RefundSplit, limitPaise: Paise | null): boolean {
  return split.moneyMode === "cash" && limitPaise !== null && split.moneyPaise > limitPaise;
}

/** A role's cash-refund limit in paise; null = none (the Owner, or no limit set). Same rule as public.cash_refund_limit_for. */
export function cashRefundLimitOf(role: { system_key?: string | null; max_cash_refund_paise?: number | string | null } | null | undefined): Paise | null {
  if (!role || role.system_key === "owner") return null;
  const v = role.max_cash_refund_paise;
  return v === null || v === undefined || v === "" ? null : Number(v);
}
