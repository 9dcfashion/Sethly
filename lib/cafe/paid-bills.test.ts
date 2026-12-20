import { describe, expect, it } from "vitest";
import type { BillItem } from "@/lib/restaurant/bill";
import { stillToPay } from "./paid-bills";

const base = { price_includes_tax: true, cess_rate: 0, modifiers: [], status: "served" as const, is_comp: false, hsn_code: "996331", unit_code: "NOS", gst_rate: 5 };
const line = (id: string, name: string, rupees: number, bill_no: number): BillItem => ({
  ...base,
  id,
  product_id: `p-${id}`,
  name,
  unit_price_paise: rupees * 100,
  quantity: "1",
  bill_no,
});

// D01: Table 4 after Aditi's own bill (bill 2) was paid.
const items = [
  line("cap1", "Cappuccino", 180, 1),
  line("puff1", "Chicken puff", 90, 1),
  line("coke", "Coke (served)", 60, 1),
  line("cap2", "Cappuccino", 180, 2),
  line("puff2", "Chicken puff", 90, 2),
  { ...line("gone", "Chicken 65", 320, 1), status: "void" as const },
];
const opts = { chargeTax: true, roundOff: true };

describe("still to pay on a split table (D01, D05)", () => {
  it("is nothing special while no bill is paid", () => {
    expect(stillToPay(items, [{ bill_no: 1, invoice_id: null }, { bill_no: 2, invoice_id: null }], opts)).toBeNull();
    expect(stillToPay(items, [], opts)).toBeNull();
  });

  it("leaves the paid bill out: ₹330 still to pay, not the table's ₹600", () => {
    expect(stillToPay(items, [{ bill_no: 2, invoice_id: "inv-aditi" }], opts)).toEqual({ paidBillNos: [2], stillToPayPaise: 330_00 });
  });

  it("adds up every unpaid bill and is 0 when all are paid", () => {
    const three = [...items, line("coffee", "Filter coffee", 60, 3)];
    expect(stillToPay(three, [{ bill_no: 2, invoice_id: "a" }], opts)?.stillToPayPaise).toBe(390_00);
    expect(stillToPay(items, [{ bill_no: 1, invoice_id: "a" }, { bill_no: 2, invoice_id: "b" }], opts)).toEqual({ paidBillNos: [1, 2], stillToPayPaise: 0 });
  });
});
