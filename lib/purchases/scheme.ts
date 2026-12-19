import { Decimal, type Paise } from "@/lib/money";

/**
 * Free goods, short supply and returns on a purchase line. These mirror the
 * database (post_purchase_bill, raise_shortage_claim and post_purchase_return
 * in 20261219070400_purchase_returns.sql) so the screens show the numbers the
 * server will store.
 *
 *   received  = billed − short + free
 *   cost/unit = taxable × (billed − short) ÷ billed ÷ received
 *   shortage  = each amount × short ÷ billed (the billed rate)
 *   return    = (each amount − its shortage share) × returned ÷ received
 */

type Qty = string | number | Decimal;

const d = (q: Qty | null | undefined) => new Decimal(q === null || q === undefined || q === "" ? 0 : q);

/** Postgres round() on numeric: half away from zero. */
function pgRound(value: Decimal): Paise {
  return value.isNegative()
    ? value.abs().toDecimalPlaces(0, Decimal.ROUND_HALF_UP).negated().toNumber()
    : value.toDecimalPlaces(0, Decimal.ROUND_HALF_UP).toNumber();
}

/** What arrived and goes into stock. */
export function receivedQuantity(billed: Qty, short: Qty | null | undefined, free: Qty | null | undefined): Decimal {
  return d(billed).minus(d(short)).plus(d(free));
}

/** Cost per unit before tax after the scheme and the shortage, whole paise. Null when nothing arrived. */
export function schemeCostPaise(args: { taxablePaise: Paise; billed: Qty; short?: Qty | null; free?: Qty | null }): Paise | null {
  const billed = d(args.billed);
  const received = receivedQuantity(billed, args.short, args.free);
  if (billed.lte(0) || received.lte(0)) return null;
  return pgRound(new Decimal(args.taxablePaise).times(billed.minus(d(args.short))).dividedBy(billed).dividedBy(received));
}

export interface LineAmounts {
  taxablePaise: Paise;
  cgstPaise: Paise;
  sgstPaise: Paise;
  igstPaise: Paise;
  cessPaise: Paise;
}

export function totalOf(a: LineAmounts): Paise {
  return a.taxablePaise + a.cgstPaise + a.sgstPaise + a.igstPaise + a.cessPaise;
}

function scale(a: LineAmounts, ratio: (paise: Paise) => Paise): LineAmounts {
  return {
    taxablePaise: ratio(a.taxablePaise),
    cgstPaise: ratio(a.cgstPaise),
    sgstPaise: ratio(a.sgstPaise),
    igstPaise: ratio(a.igstPaise),
    cessPaise: ratio(a.cessPaise),
  };
}

/** The claim for goods billed but not received, at the billed rate. */
export function shortageClaim(line: LineAmounts, billed: Qty, short: Qty | null | undefined): LineAmounts {
  const b = d(billed);
  const s = d(short);
  if (b.lte(0) || s.lte(0)) return scale(line, () => 0);
  return scale(line, (p) => pgRound(new Decimal(p).times(s).dividedBy(b)));
}

/**
 * The value of `qty` units sent back from a line, at what they really cost.
 * `already` is what earlier returns of the line took (quantity and amounts):
 * the last return takes exactly what is left.
 */
export function returnValue(args: {
  line: LineAmounts;
  billed: Qty;
  short?: Qty | null;
  free?: Qty | null;
  qty: Qty;
  already?: { qty: Qty; amounts: LineAmounts } | null;
}): LineAmounts {
  const received = receivedQuantity(args.billed, args.short, args.free);
  const shortShare = shortageClaim(args.line, args.billed, args.short);
  const net: LineAmounts = {
    taxablePaise: args.line.taxablePaise - shortShare.taxablePaise,
    cgstPaise: args.line.cgstPaise - shortShare.cgstPaise,
    sgstPaise: args.line.sgstPaise - shortShare.sgstPaise,
    igstPaise: args.line.igstPaise - shortShare.igstPaise,
    cessPaise: args.line.cessPaise - shortShare.cessPaise,
  };
  const doneQty = d(args.already?.qty);
  const qty = d(args.qty);
  if (received.lte(0) || qty.lte(0)) return scale(net, () => 0);
  if (qty.equals(received.minus(doneQty))) {
    const done = args.already?.amounts ?? scale(net, () => 0);
    return {
      taxablePaise: Math.max(net.taxablePaise - done.taxablePaise, 0),
      cgstPaise: Math.max(net.cgstPaise - done.cgstPaise, 0),
      sgstPaise: Math.max(net.sgstPaise - done.sgstPaise, 0),
      igstPaise: Math.max(net.igstPaise - done.igstPaise, 0),
      cessPaise: Math.max(net.cessPaise - done.cessPaise, 0),
    };
  }
  return scale(net, (p) => Math.max(pgRound(new Decimal(p).times(qty).dividedBy(received)), 0));
}

/** How many units of a line can still go back. */
export function returnableQuantity(args: { billed: Qty; short?: Qty | null; free?: Qty | null; returned?: Qty | null }): Decimal {
  const left = receivedQuantity(args.billed, args.short, args.free).minus(d(args.returned));
  return left.isNegative() ? new Decimal(0) : left;
}

/** Still to pay on a bill: total − paid − debit notes, never below zero. */
export function billBalancePaise(bill: { total_paise: Paise | string; amount_paid_paise: Paise | string; returned_paise?: Paise | string | null }): Paise {
  return Math.max(0, Number(bill.total_paise) - Number(bill.amount_paid_paise) - Number(bill.returned_paise ?? 0));
}
