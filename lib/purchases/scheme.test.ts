import { describe, expect, it } from "vitest";
import { purchaseBillSchema } from "@/lib/validation/purchases";
import { buildPurchasePayload } from "./compute";
import { billToPrefill, prefillToFormValues } from "./prefill";
import {
  billBalancePaise,
  receivedQuantity,
  returnValue,
  returnableQuantity,
  schemeCostPaise,
  shortageClaim,
  totalOf,
} from "./scheme";

const OUTLET = "11111111-1111-4111-8111-111111111111";
const PRODUCT = "22222222-2222-4222-8222-222222222222";

describe("C03 scheme and short supply", () => {
  it("free goods lower the cost per pack: ₹9,144 ÷ 1,320 = ₹6.93", () => {
    expect(receivedQuantity(1200, 0, 120).toString()).toBe("1320");
    expect(schemeCostPaise({ taxablePaise: 9_144_00, billed: 1200, free: 120 })).toBe(6_93);
  });

  it("a short supply keeps the billed rate per unit that arrived", () => {
    expect(receivedQuantity(48, 4, 0).toString()).toBe("44");
    expect(schemeCostPaise({ taxablePaise: 1_828_80, billed: 48, short: 4 })).toBe(38_10);
    expect(schemeCostPaise({ taxablePaise: 100_00, billed: 2, short: 2 })).toBeNull();
  });

  it("claims ₹152.40 + ₹7.62 GST = ₹160.02 for 4 short namkeen packs", () => {
    const claim = shortageClaim({ taxablePaise: 1_828_80, cgstPaise: 45_72, sgstPaise: 45_72, igstPaise: 0, cessPaise: 0 }, 48, 4);
    expect(claim).toEqual({ taxablePaise: 152_40, cgstPaise: 3_81, sgstPaise: 3_81, igstPaise: 0, cessPaise: 0 });
    expect(totalOf(claim)).toBe(160_02);
  });

  it("an expiry return of 36 cream biscuits takes half of a 72-pack line", () => {
    const line = { taxablePaise: 1_645_92, cgstPaise: 41_15, sgstPaise: 41_15, igstPaise: 0, cessPaise: 0 };
    const first = returnValue({ line, billed: 72, qty: 36 });
    expect(first).toEqual({ taxablePaise: 822_96, cgstPaise: 20_58, sgstPaise: 20_58, igstPaise: 0, cessPaise: 0 });
    // The last 36 take exactly what is left, so the two returns add up to the line.
    const last = returnValue({ line, billed: 72, qty: 36, already: { qty: 36, amounts: first } });
    expect(totalOf(first) + totalOf(last)).toBe(totalOf(line));
  });

  it("returns from a scheme line are valued after the free goods", () => {
    // 11 packs arrived for the price of 10: each is worth 10/11 of the rate.
    const line = { taxablePaise: 100_00, cgstPaise: 2_50, sgstPaise: 2_50, igstPaise: 0, cessPaise: 0 };
    expect(returnValue({ line, billed: 10, free: 1, qty: 11 }).taxablePaise).toBe(100_00);
    expect(returnValue({ line, billed: 10, free: 1, qty: 1 }).taxablePaise).toBe(9_09);
  });

  it("how much can still go back, and what is still to pay", () => {
    expect(returnableQuantity({ billed: 48, short: 4, returned: 10 }).toString()).toBe("34");
    expect(returnableQuantity({ billed: 5, returned: 9 }).toString()).toBe("0");
    expect(billBalancePaise({ total_paise: 11_520_82, amount_paid_paise: 5_000_00, returned_paise: 160_02 })).toBe(6_360_80);
    expect(billBalancePaise({ total_paise: 100, amount_paid_paise: 100, returned_paise: 50 })).toBe(0);
  });
});

describe("purchase line extras through the form", () => {
  const base = {
    id: "",
    outlet_id: OUTLET,
    vendor_id: "",
    vendor_invoice_number: "D-1",
    vendor_invoice_date: "2026-12-01",
    due_date: "",
    is_inter_state: false,
    round_off: "",
    notes: "",
    attachment_paths: [],
  };
  const line = {
    product_id: PRODUCT,
    description: "Glucose biscuits",
    hsn_code: "1905",
    quantity: "1200",
    unit_code: "PCS",
    rate: "7.62",
    price_includes_tax: false,
    discount: "",
    gst_rate: "5",
    cess_rate: "0",
  };

  it("blank free / short / batch stay as before", () => {
    const bill = purchaseBillSchema.parse({ ...base, lines: [line] });
    expect(bill.lines[0]).toMatchObject({ free_quantity: "0", short_quantity: "0", itc_eligible: true, batch_no: null, expiry_date: null, mrp_paise: null });
    expect(bill.due_date).toBeNull();
  });

  it("free goods, a batch and no GST credit go into the payload; an expense line drops them", () => {
    const bill = purchaseBillSchema.parse({
      ...base,
      due_date: "2026-12-15",
      lines: [
        { ...line, free_quantity: "120", batch_no: " B-1209 ", expiry_date: "2027-03-31", mrp: "10", itc_eligible: false },
        { ...line, product_id: "", description: "Freight", quantity: "1", rate: "50", free_quantity: "3", batch_no: "X" },
      ],
    });
    const payload = buildPurchasePayload({ businessId: "b", placeOfSupplyState: "27", bill });
    expect(payload.due_date).toBe("2026-12-15");
    expect(payload.items[0]).toMatchObject({ free_quantity: "120", batch_no: "B-1209", expiry_date: "2027-03-31", mrp_paise: 10_00, itc_eligible: false });
    expect(payload.items[0].taxable_paise).toBe(9_144_00); // free goods do not change the amount
    expect(payload.items[1]).toMatchObject({ free_quantity: "0", batch_no: null, expiry_date: null, mrp_paise: null });
  });

  it("rejects a short quantity above the billed quantity", () => {
    const r = purchaseBillSchema.safeParse({ ...base, lines: [{ ...line, quantity: "48", short_quantity: "49" }] });
    expect(r.success).toBe(false);
    expect(r.error?.issues[0].path).toEqual(["lines", 0, "short_quantity"]);
  });

  it("a saved draft brings the extras back into the form", () => {
    const bill = purchaseBillSchema.parse({ ...base, lines: [{ ...line, free_quantity: "120", short_quantity: "0", expiry_date: "2027-01-01", mrp: "10.00" }] });
    const payload = buildPurchasePayload({ businessId: "b", placeOfSupplyState: "27", bill });
    const values = prefillToFormValues(billToPrefill({ ...payload, id: "33333333-3333-4333-8333-333333333333" }, payload.items), { outletId: OUTLET, isInterState: false });
    expect(values.lines[0]).toMatchObject({ free_quantity: "120", short_quantity: "", expiry_date: "2027-01-01", mrp: "10.00", itc_eligible: true });
  });
});
