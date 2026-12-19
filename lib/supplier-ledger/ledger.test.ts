import { describe, expect, it } from "vitest";
import { allocateOldestFirst, balanceOf, daysBetween, duesByVendor, withRunningBalance, type OpenBill } from "./ledger";

const bill = (over: Partial<OpenBill>): OpenBill => ({
  id: "b",
  vendor_id: "v1",
  vendor_invoice_number: "INV",
  vendor_invoice_date: "2026-12-01",
  due_date: null,
  total_paise: 0,
  amount_paid_paise: 0,
  returned_paise: 0,
  ...over,
});

describe("C03 supplier balance", () => {
  it("bill − ₹5,000 paid − shortage claim = still to pay", () => {
    expect(balanceOf(bill({ total_paise: 11_521_44, amount_paid_paise: 5_000_00, returned_paise: 160_02 }))).toBe(6_361_42);
    expect(balanceOf(bill({ total_paise: 100, amount_paid_paise: 80, returned_paise: 50 }))).toBe(0);
  });

  it("dues per supplier: overdue first, then most owed", () => {
    const today = "2026-12-19";
    const dues = duesByVendor(
      [
        bill({ id: "1", vendor_id: "sharma", total_paise: 10_000_00, due_date: "2026-12-15" }), // 4 days late
        bill({ id: "2", vendor_id: "sharma", total_paise: 2_000_00, due_date: "2026-12-29" }),
        bill({ id: "3", vendor_id: "mehta", total_paise: 50_000_00, due_date: "2026-12-25" }),
        bill({ id: "4", vendor_id: "paid", total_paise: 100, amount_paid_paise: 100 }),
      ],
      today,
    );
    expect(dues.map((d) => d.vendorId)).toEqual(["sharma", "mehta"]);
    expect(dues[0]).toMatchObject({ duePaise: 12_000_00, overduePaise: 10_000_00, billCount: 2, overdueCount: 1, nextDue: "2026-12-15", mostDaysLate: 4 });
    expect(dues[1]).toMatchObject({ duePaise: 50_000_00, overduePaise: 0, nextDue: "2026-12-25" });
  });

  it("a payment settles the oldest bill first", () => {
    const bills = [
      bill({ id: "new", vendor_invoice_date: "2026-12-01", total_paise: 11_521_44, returned_paise: 160_02 }),
      bill({ id: "old", vendor_invoice_date: "2026-11-10", total_paise: 1_728_22 }),
    ];
    expect(allocateOldestFirst(bills, 5_000_00)).toEqual([
      { billId: "old", amountPaise: 1_728_22 },
      { billId: "new", amountPaise: 3_271_78 },
    ]);
    expect(allocateOldestFirst(bills, 1_000_00)).toEqual([{ billId: "old", amountPaise: 1_000_00 }]);
  });

  it("the statement keeps a running balance, oldest first", () => {
    const rows = withRunningBalance([
      { id: "p", date: "2026-12-05", at: "2026-12-05T10:00:00Z", kind: "payment", ref: "UPI", debitPaise: 0, creditPaise: 5_000_00 },
      { id: "b", date: "2026-12-01", at: "2026-12-01T10:00:00Z", kind: "bill", ref: "D-1", debitPaise: 11_521_44, creditPaise: 0 },
      { id: "s", date: "2026-12-01", at: "2026-12-01T10:00:01Z", kind: "shortage", ref: "DN/2627/00001", debitPaise: 0, creditPaise: 160_02 },
    ]);
    expect(rows.map((r) => [r.id, r.balancePaise])).toEqual([
      ["b", 11_521_44],
      ["s", 11_361_42],
      ["p", 6_361_42],
    ]);
  });

  it("counts days between calendar dates", () => {
    expect(daysBetween("2026-12-15", "2026-12-19")).toBe(4);
    expect(daysBetween("2026-02-28", "2026-03-01")).toBe(1);
  });
});
