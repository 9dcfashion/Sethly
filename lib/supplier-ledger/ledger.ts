/**
 * Pure helpers for the supplier ledger: what you owe each supplier, what is
 * overdue, and a statement with a running balance. Money is integer paise.
 *
 * A bill adds to what you owe; a payment and a debit note (goods returned,
 * short supply) take it down. Still to pay on a bill = total − paid − debit
 * notes, never below zero (the same rule as the database).
 */

export interface OpenBill {
  id: string;
  vendor_id: string;
  vendor_invoice_number: string | null;
  vendor_invoice_date: string | null;
  due_date: string | null;
  total_paise: number;
  amount_paid_paise: number;
  returned_paise: number;
}

export function balanceOf(bill: Pick<OpenBill, "total_paise" | "amount_paid_paise" | "returned_paise">): number {
  return Math.max(0, Number(bill.total_paise) - Number(bill.amount_paid_paise) - Number(bill.returned_paise ?? 0));
}

/** Whole days from `from` to `to` (YYYY-MM-DD, IST calendar days). */
export function daysBetween(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);
}

export interface VendorDues {
  vendorId: string;
  duePaise: number;
  overduePaise: number;
  billCount: number;
  overdueCount: number;
  /** Earliest due date among bills still to pay (null when none has a date). */
  nextDue: string | null;
  /** Days the oldest overdue bill is late (0 when nothing is overdue). */
  mostDaysLate: number;
}

/** What is owed to each supplier, most overdue first, then most owed. */
export function duesByVendor(bills: readonly OpenBill[], today: string): VendorDues[] {
  const map = new Map<string, VendorDues>();
  for (const bill of bills) {
    const due = balanceOf(bill);
    if (due <= 0) continue;
    const entry = map.get(bill.vendor_id) ?? {
      vendorId: bill.vendor_id,
      duePaise: 0,
      overduePaise: 0,
      billCount: 0,
      overdueCount: 0,
      nextDue: null,
      mostDaysLate: 0,
    };
    entry.duePaise += due;
    entry.billCount += 1;
    if (bill.due_date) {
      if (bill.due_date < today) {
        entry.overduePaise += due;
        entry.overdueCount += 1;
        entry.mostDaysLate = Math.max(entry.mostDaysLate, daysBetween(bill.due_date, today));
      }
      if (entry.nextDue === null || bill.due_date < entry.nextDue) entry.nextDue = bill.due_date;
    }
    map.set(bill.vendor_id, entry);
  }
  return [...map.values()].sort((a, b) => b.overduePaise - a.overduePaise || b.duePaise - a.duePaise || a.vendorId.localeCompare(b.vendorId));
}

/** How a payment of `amount` will settle the supplier's bills: oldest bill date first (as pay_vendor does). */
export function allocateOldestFirst(bills: readonly OpenBill[], amountPaise: number): Array<{ billId: string; amountPaise: number }> {
  const open = bills
    .filter((b) => balanceOf(b) > 0)
    .sort((a, b) => (a.vendor_invoice_date ?? "9999").localeCompare(b.vendor_invoice_date ?? "9999") || a.id.localeCompare(b.id));
  const out: Array<{ billId: string; amountPaise: number }> = [];
  let left = amountPaise;
  for (const bill of open) {
    if (left <= 0) break;
    const take = Math.min(left, balanceOf(bill));
    out.push({ billId: bill.id, amountPaise: take });
    left -= take;
  }
  return out;
}

export type LedgerKind = "bill" | "payment" | "return" | "shortage" | "rate";

export interface LedgerEntry {
  id: string;
  date: string;
  /** Tie-break inside a day: when it was entered. */
  at: string;
  kind: LedgerKind;
  ref: string;
  /** What you owe goes up by this (bills). */
  debitPaise: number;
  /** What you owe goes down by this (payments, debit notes). */
  creditPaise: number;
  href?: string;
  note?: string;
}

/** Oldest first, with the balance after each entry. */
export function withRunningBalance(entries: readonly LedgerEntry[]): Array<LedgerEntry & { balancePaise: number }> {
  const sorted = [...entries].sort((a, b) => a.date.localeCompare(b.date) || a.at.localeCompare(b.at) || a.id.localeCompare(b.id));
  let balance = 0;
  return sorted.map((e) => {
    balance += e.debitPaise - e.creditPaise;
    return { ...e, balancePaise: balance };
  });
}
