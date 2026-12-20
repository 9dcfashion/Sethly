/**
 * A split table where some guests have paid (D01: Aditi paid her ₹270 and left;
 * D05: Family A paid). The order screen must not keep showing the whole table's
 * total with nothing marking which dishes are paid: it shows "Still to pay" for
 * the unpaid bills only, priced exactly as the settle screen prices them.
 */
import { billNumbers, computeOrderBill, type BillItem, type OrderBillOptions } from "@/lib/restaurant/bill";
import { paidBillNos, type BillLink } from "@/lib/settle/split";

export interface PaidSoFar {
  /** Bill numbers already paid, lowest first. */
  paidBillNos: number[];
  /** What the unpaid bills come to (0 when every bill with dishes is paid). */
  stillToPayPaise: number;
}

/** Null when no bill of the order is paid yet, or when the bills cannot be worked out. */
export function stillToPay(items: readonly BillItem[], links: readonly BillLink[], opts: OrderBillOptions): PaidSoFar | null {
  const paid = paidBillNos(links);
  if (paid.size === 0) return null;
  try {
    const open = billNumbers(items).filter((n) => !paid.has(n));
    const stillToPayPaise = open.reduce((sum, billNo) => sum + computeOrderBill(items, { ...opts, billNo }).totals.totalPaise, 0);
    return { paidBillNos: [...paid].sort((a, b) => a - b), stillToPayPaise };
  } catch {
    return null;
  }
}
