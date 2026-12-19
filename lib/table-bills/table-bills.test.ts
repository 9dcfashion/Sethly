import { describe, expect, it } from "vitest";
import { gstinCheckChar, resolvePlaceOfSupply, isInterState } from "@/lib/gst";
import { computeOrderBill, type BillItem, type OrderBillOptions } from "@/lib/restaurant/bill";
import { emptyDraft, fillBalance, planPayments, startSplit, typeSplitAmount } from "@/lib/settle/payments";
import { discountBlockMessage } from "@/lib/settle/sale";
import { splitBills } from "@/lib/settle/split";
import { settleOrderBillSchema } from "@/lib/settle/schema";
import { saleInputSchema } from "@/lib/validation/sales";
import { buildOrderSaleInput } from "@/lib/settle/sale";
import { RESTAURANT_POS_REASON, companyBillSchema, companySaleFields, customerAddress } from "./company";
import { defaultTipMode, tipChargeText, tipFromPercent, tipLooksTooBig, tipSchema, totalWithTip } from "./tips";
import { shareSuffix, withShareLabel } from "./share-label";

/** Case C10: a Lucknow family restaurant, 5 % GST, prices exclude GST. */
const OPTS: OrderBillOptions = { chargeTax: true, roundOff: true };

let seq = 0;
function item(over: Partial<BillItem> = {}): BillItem {
  seq += 1;
  return {
    id: `item-${seq}`,
    product_id: `p-${seq}`,
    name: "Dish",
    variant_label: null,
    unit_price_paise: 10000,
    price_includes_tax: false,
    gst_rate: 5,
    cess_rate: 0,
    hsn_code: "996331",
    unit_code: "NOS",
    quantity: 1,
    modifiers: [],
    status: "served",
    bill_no: 1,
    is_comp: false,
    ...over,
  };
}

function gstin(first14: string): string {
  return `${first14}${gstinCheckChar(first14)}`;
}

describe("discount on one split bill (C10: family B gets 10 %)", () => {
  // Family A's part (₹1,700) on bill 1, family B's (₹3,160) on bill 2, a free gulab jamun on bill 2.
  const items = [
    item({ unit_price_paise: 170000, bill_no: 1 }),
    item({ unit_price_paise: 316000, bill_no: 2 }),
    item({ name: "Gulab jamun", unit_price_paise: 12000, bill_no: 2, is_comp: true }),
  ];

  it("only bill 2 gets it, before GST: ₹2,844 + ₹142.20 GST = ₹2,986.20 → ₹2,986", () => {
    const opts = { ...OPTS, billDiscounts: { 2: { kind: "percent" as const, percent: 10 } } };
    const a = computeOrderBill(items, { ...opts, billNo: 1 });
    const b = computeOrderBill(items, { ...opts, billNo: 2 });
    expect(a.discountPaise).toBe(0);
    expect(a.totals.totalPaise).toBe(178500); // ₹1,700 + ₹85
    expect(b.discountPaise).toBe(31600);
    expect(b.totals.taxablePaise).toBe(284400);
    expect(b.totals.cgstPaise + b.totals.sgstPaise).toBe(14220);
    expect(b.totals.totalPaise).toBe(298600);
    expect(b.compCount).toBe(1);
  });

  it("replaces the order discount on that bill; a fixed order discount is shared by the other bills only", () => {
    const three = [...items, item({ unit_price_paise: 100000, bill_no: 3 })];
    const opts = {
      ...OPTS,
      discount: { kind: "amount" as const, paise: 27000 },
      billDiscounts: { 2: { kind: "percent" as const, percent: 10 } },
    };
    const one = computeOrderBill(three, { ...opts, billNo: 1 });
    const two = computeOrderBill(three, { ...opts, billNo: 2 });
    const tri = computeOrderBill(three, { ...opts, billNo: 3 });
    expect(two.discountPaise).toBe(31600);
    // ₹270 between bills 1 (₹1,700) and 3 (₹1,000): ₹170 and ₹100.
    expect(one.discountPaise).toBe(17000);
    expect(tri.discountPaise).toBe(10000);
    // The whole order (the board's running total) is the sum of the bills.
    expect(computeOrderBill(three, opts).discountPaise).toBe(17000 + 31600 + 10000);
  });

  it("a % order discount stays on the bills without their own", () => {
    const opts = {
      ...OPTS,
      discount: { kind: "percent" as const, percent: 5 },
      billDiscounts: { 2: { kind: "amount" as const, paise: 50000 } },
    };
    expect(computeOrderBill(items, { ...opts, billNo: 1 }).discountPaise).toBe(8500);
    expect(computeOrderBill(items, { ...opts, billNo: 2 }).discountPaise).toBe(50000);
  });

  it("without bill discounts nothing changes", () => {
    const opts = { ...OPTS, discount: { kind: "amount" as const, paise: 10000 } };
    expect(computeOrderBill(items, { ...opts, billNo: 1, billDiscounts: {} }).totals).toEqual(
      computeOrderBill(items, { ...opts, billNo: 1 }).totals,
    );
    expect(computeOrderBill(items, { ...opts, billNo: 1, billDiscounts: { 2: null } }).totals).toEqual(
      computeOrderBill(items, { ...opts, billNo: 1 }).totals,
    );
  });

  it("the cashier's limit is checked on that bill alone (a manager PIN can take over here later)", () => {
    const opts = { ...OPTS, billDiscounts: { 2: { kind: "percent" as const, percent: 10 } } };
    const split = splitBills(items, [], opts);
    if (!split.ok) throw new Error(split.error);
    expect(discountBlockMessage(split.bills[0].bill, 5)).toBeNull();
    expect(discountBlockMessage(split.bills[1].bill, 5)).toMatch(/10% discount, more than your limit of 5%/);
  });
});

describe("company bill from a table (C09: Rohit's company, GSTIN from Karnataka)", () => {
  const karnataka = gstin("29AABCR1234Q1Z");
  const company = companyBillSchema.parse({ gstin: karnataka.toLowerCase(), name: "Rohit Tech Pvt Ltd", address: "MG Road, Bengaluru", pincode: "560001" });

  it("validates the GSTIN with the shared validator and says what is wrong", () => {
    expect(company.gstin).toBe(karnataka);
    const typo = companyBillSchema.safeParse({ gstin: `${karnataka.slice(0, 14)}0`, name: "X Ltd", address: "Somewhere 1" });
    expect(typo.success).toBe(false);
    expect(typo.error?.issues[0].message).toMatch(/check digit/);
    expect(companyBillSchema.safeParse({ gstin: karnataka, name: "X", address: "" }).success).toBe(false);
  });

  it("keeps CGST + SGST: the place of supply is pinned to the restaurant's state", () => {
    const fields = companySaleFields(company, "27", { phone: "+919876543210", email: null });
    expect(fields.supply_type).toBe("b2b");
    expect(fields.customer).toMatchObject({ name: "Rohit Tech Pvt Ltd", gstin: karnataka, state_code: "29", address: "MG Road, Bengaluru" });
    expect(fields.place_of_supply_override).toEqual({ state_code: "27", reason: RESTAURANT_POS_REASON });
    const pos = resolvePlaceOfSupply({
      sellerState: "27",
      supplyType: "b2b",
      customerGstin: karnataka,
      overrideStateCode: fields.place_of_supply_override?.state_code,
    });
    expect(isInterState("27", pos.stateCode)).toBe(false);
    expect(RESTAURANT_POS_REASON.length).toBeLessThanOrEqual(200);
  });

  it("needs no override for a company from the same state", () => {
    const local = companyBillSchema.parse({ gstin: "27AAACG1234F1Z4", name: "Local Co", address: "FC Road, Pune" });
    expect(companySaleFields(local, "27").place_of_supply_override).toBeNull();
  });

  it("builds a sale the server accepts as a B2B invoice", () => {
    const bill = computeOrderBill([item({ unit_price_paise: 64324, product_id: "8f1c2b8a-3e4d-4f5a-9b6c-7d8e9f0a1b2c" })], OPTS);
    const input = buildOrderSaleInput({
      bill,
      clientUuid: "6f1c2b8a-3e4d-4f5a-9b6c-7d8e9f0a1b2c",
      outletId: "7f1c2b8a-3e4d-4f5a-9b6c-7d8e9f0a1b2c",
      guest: { customerId: null, name: "Rohit", phone: "9876543210", email: null },
      payments: [{ mode: "card", amount_paise: bill.totals.totalPaise, reference: null }],
      notify: { email: false, whatsapp: false },
      whatsappOptIn: false,
      notes: "Order #12 · Table 7",
    });
    Object.assign(input, companySaleFields(company, "27", { phone: "+919876543210", email: null }));
    const parsed = saleInputSchema.parse(input);
    expect(parsed.supply_type).toBe("b2b");
    expect(parsed.customer.gstin).toBe(karnataka);
    expect(parsed.place_of_supply_override?.state_code).toBe("27");
  });

  it("lets a company bill go on a tab without the guest's mobile", () => {
    const base = {
      order_id: "6f1c2b8a-3e4d-4f5a-9b6c-7d8e9f0a1b2c",
      bill_no: 1,
      expected_total_paise: 1000,
      payments: [{ mode: "credit", amount_paise: 1000 }],
    };
    expect(settleOrderBillSchema.safeParse(base).success).toBe(false);
    expect(settleOrderBillSchema.safeParse({ ...base, company: { gstin: karnataka, name: "Rohit Tech", address: "MG Road" } }).success).toBe(true);
  });

  it("joins a saved address into one line", () => {
    expect(customerAddress({ address_line1: "12 MG Road", address_line2: null, city: "Bengaluru" })).toBe("12 MG Road, Bengaluru");
    expect(customerAddress({})).toBeNull();
  });
});

describe("tips (C10: ₹200 on the card machine, outside the bill)", () => {
  it("is recorded apart: the invoice stays ₹2,986 and the card is charged ₹3,186", () => {
    expect(totalWithTip(298600, { amount_paise: 20000, mode: "card" }, "card")).toBe(318600);
    expect(totalWithTip(298600, { amount_paise: 20000, mode: "cash" }, "card")).toBe(298600);
    expect(tipChargeText("card", 298600, 20000)).toBe("Card ₹3,186.00 (bill ₹2,986.00 + tip ₹200.00)");
  });

  it("works out a % tip to the nearest rupee", () => {
    expect(tipFromPercent(298600, 10)).toBe(29900);
    expect(tipFromPercent(46500, 5)).toBe(2300);
    expect(tipFromPercent(0, 10)).toBe(0);
  });

  it("guesses how the tip is paid from the bill's payment", () => {
    expect(defaultTipMode([{ mode: "card", amount_paise: 100 }])).toBe("card");
    expect(defaultTipMode([{ mode: "cash", amount_paise: 100 }, { mode: "upi", amount_paise: 100 }])).toBe("upi");
    expect(defaultTipMode([{ mode: "cash", amount_paise: 100 }])).toBe("cash");
    expect(defaultTipMode([])).toBe("cash");
  });

  it("checks the amount and the mode, and flags a tip over half the bill", () => {
    expect(tipSchema.safeParse({ amount_paise: 20000, mode: "card" }).success).toBe(true);
    expect(tipSchema.safeParse({ amount_paise: 0, mode: "card" }).success).toBe(false);
    expect(tipSchema.safeParse({ amount_paise: 100, mode: "credit" }).success).toBe(false);
    expect(tipLooksTooBig(100000, 60000)).toBe(true);
    expect(tipLooksTooBig(100000, 20000)).toBe(false);
  });
});

describe("several guests paying one bill: ₹500 cash, ₹700 UPI, the rest by card", () => {
  it("adds up to the bill and the rest lands on the card", () => {
    const total = 160600;
    let draft = startSplit(emptyDraft("cash"), total);
    draft = typeSplitAmount(draft, "cash", "500", total);
    draft = typeSplitAmount(draft, "upi", "700", total);
    draft = fillBalance(draft, "card", total);
    const plan = planPayments(total, draft, { tabAllowed: false });
    expect(plan.ok).toBe(true);
    expect(plan.payments.map((p) => [p.mode, p.amount_paise])).toEqual([
      ["cash", 50000],
      ["upi", 70000],
      ["card", 40600],
    ]);
  });
});

describe("share label", () => {
  it("names a share and leaves other dishes alone", () => {
    expect(withShareLabel("Dal makhani", 3)).toBe("Dal makhani (shared by 3)");
    expect(withShareLabel("Dal makhani", null)).toBe("Dal makhani");
    expect(shareSuffix(1)).toBe("");
  });
});
