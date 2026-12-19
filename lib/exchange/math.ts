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
  const sold = new Decimal(line.quantity);
  const remaining = remainingQuantity(line);
  if (qty.greaterThan(remaining)) throw new Error(`Only ${remaining.toString()} can still be returned`);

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
