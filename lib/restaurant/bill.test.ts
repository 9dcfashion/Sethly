import { describe, expect, it } from "vitest";
import { computeInvoice, diffTotals } from "@/lib/gst";
import { saleInputSchema, type SaleInput } from "@/lib/validation/sales";
import {
  DEFAULT_SERVICE_CHARGE_GST_RATE,
  SERVICE_CHARGE_SAC,
  billNumbers,
  computeOrderBill,
  isBillableItem,
  orderBillOptions,
  serviceChargeGstRateFor,
  type BillItem,
  type OrderBill,
  type OrderBillOptions,
} from "./bill";
import { itemDisplayName, orderTitle } from "./labels";

const P_CAPPUCCINO = "a3b1f6f0-52f5-4c0b-9a50-7a6d0c1e0001";
const P_SANDWICH = "a3b1f6f0-52f5-4c0b-9a50-7a6d0c1e0002";
const P_BROWNIE = "a3b1f6f0-52f5-4c0b-9a50-7a6d0c1e0003";
const P_LATTE_L = "a3b1f6f0-52f5-4c0b-9a50-7a6d0c1e0004";
const OUTLET = "5d0c6a51-9a59-4c0e-8f65-0e9a4d1d2b22";
const CLIENT_UUID = "0b9f4c2e-6f1d-4a57-9d55-2f0d3c7a1e11";

/** GST rates seeded in gst_rates and units in the units table (what postInvoice checks manual lines against). */
const ACTIVE_RATES = new Set([0, 0.25, 1.5, 3, 5, 18, 40]);
const UNITS = new Set(["PCS", "NOS", "KGS", "GMS", "PLT"]);

let seq = 0;
function item(over: Partial<BillItem> = {}): BillItem {
  seq += 1;
  return {
    id: `item-${seq}`,
    product_id: P_CAPPUCCINO,
    name: "Cappuccino",
    variant_label: null,
    unit_price_paise: 18000,
    price_includes_tax: true,
    gst_rate: 5,
    cess_rate: 0,
    hsn_code: "996331",
    unit_code: "PCS",
    quantity: 1,
    modifiers: [],
    status: "sent",
    bill_no: 1,
    is_comp: false,
    ...over,
  };
}

const shot = { modifier_id: "m-shot", group_id: "g-extras", name: "Extra shot", price_paise: 4000 };
const oatMilk = { modifier_id: "m-oat", group_id: "g-milk", name: "Oat milk", price_paise: 3000 };
const lessSugar = { modifier_id: "m-sugar", group_id: "g-sugar", name: "Less sugar", price_paise: 0 };

const cappuccinoWithShot = () => item({ quantity: 2, modifiers: [shot, lessSugar] });
const sandwich = (over: Partial<BillItem> = {}) =>
  item({ product_id: P_SANDWICH, name: "Paneer Sandwich", unit_price_paise: 20000, price_includes_tax: false, hsn_code: "996331", ...over });

const mocktail = (over: Partial<BillItem> = {}) =>
  item({ product_id: P_BROWNIE, name: "Virgin Mojito", unit_price_paise: 15000, price_includes_tax: false, gst_rate: "18.00", hsn_code: "2202", ...over });

const REGULAR: OrderBillOptions = { chargeTax: true, roundOff: true };

/**
 * What the server does with the payload: parse it with saleInputSchema, recompute
 * with the engine (same flags), compare at tolerance 0, and apply postInvoice's
 * manual-line checks (active GST rate, cess 0, known unit).
 */
function expectServerAccepts(bill: OrderBill, opts: OrderBillOptions) {
  const input: SaleInput = {
    client_uuid: CLIENT_UUID,
    outlet_id: OUTLET,
    lines: bill.lines,
    bill_discount_paise: 0,
    payments: bill.totals.totalPaise > 0 ? [{ mode: "cash", amount_paise: bill.totals.totalPaise, reference: null }] : [],
    totals: bill.totals,
  };
  const data = saleInputSchema.parse(input);
  const server = computeInvoice({
    lines: data.lines.map((l) => ({
      quantity: l.quantity,
      unitPricePaise: l.unit_price_paise,
      priceIncludesTax: l.price_includes_tax,
      discountPaise: l.discount_paise,
      gstRate: l.gst_rate,
      cessRate: l.cess_rate,
    })),
    billDiscountPaise: data.bill_discount_paise,
    chargeTax: opts.chargeTax,
    isInterState: opts.isInterState ?? false,
    roundOff: opts.roundOff,
  });
  expect(diffTotals(server, data.totals, 0)).toEqual([]);
  for (const line of data.lines) {
    if (line.product_id) continue;
    if (opts.chargeTax) {
      expect(ACTIVE_RATES.has(Number(line.gst_rate))).toBe(true);
      expect(Number(line.cess_rate)).toBe(0);
    }
    expect(UNITS.has(line.unit_code)).toBe(true);
  }
  // Payments must add up to the total exactly; the total is what the guest pays.
  expect(data.payments.reduce((s, p) => s + p.amount_paise, 0)).toBe(bill.totals.totalPaise);
}

describe("computeOrderBill: lines", () => {
  it("turns a dish into a catalog line and each priced add-on into its own manual line", () => {
    const bill = computeOrderBill([cappuccinoWithShot()], REGULAR);
    expect(bill.lines).toEqual([
      {
        product_id: P_CAPPUCCINO,
        description: "Cappuccino",
        hsn_code: "996331",
        quantity: "2",
        unit_code: "PCS",
        unit_price_paise: 18000,
        price_includes_tax: true,
        discount_paise: 0,
        gst_rate: 5,
        cess_rate: 0,
      },
      {
        product_id: null,
        description: "+ Extra shot",
        hsn_code: "996331",
        quantity: "2",
        unit_code: "NOS",
        unit_price_paise: 4000,
        price_includes_tax: true,
        discount_paise: 0,
        gst_rate: 5,
        cess_rate: 0,
      },
    ]);
    expect(bill.sources.map((s) => s.kind)).toEqual(["dish", "addon"]);
    expect(bill.sources.every((s) => s.itemId === bill.sources[0].itemId)).toBe(true);
    // 2 × ₹180 incl. 5% → CGST = SGST 8.57, taxable 342.86; 2 × ₹40 → 1.90 + 1.90, taxable 76.20.
    expect(bill.totals).toEqual({
      subtotalPaise: 44000,
      discountPaise: 0,
      taxablePaise: 41906,
      cgstPaise: 1047,
      sgstPaise: 1047,
      igstPaise: 0,
      cessPaise: 0,
      roundOffPaise: 0,
      totalPaise: 44000,
    });
    expect(bill.subtotalPaise).toBe(44000);
    expect(bill.taxPaise).toBe(2094);
    expect(bill.itemCount).toBe(1);
    expectServerAccepts(bill, REGULAR);
  });

  it("handles prices before tax (exclusive)", () => {
    const bill = computeOrderBill([sandwich()], REGULAR);
    expect(bill.lines[0]).toMatchObject({ product_id: P_SANDWICH, price_includes_tax: false, unit_price_paise: 20000 });
    expect(bill.totals).toMatchObject({ subtotalPaise: 20000, taxablePaise: 20000, cgstPaise: 500, sgstPaise: 500, totalPaise: 21000 });
    expectServerAccepts(bill, REGULAR);
  });

  it("shows the size with the dish name once, and keeps decimal quantities as strings", () => {
    const bill = computeOrderBill(
      [
        item({ product_id: P_LATTE_L, name: "Latte", variant_label: "Large", quantity: "3.000" }),
        item({ product_id: P_LATTE_L, name: "Latte (Large)", variant_label: "Large", quantity: 1.5, unit_code: "KGS" }),
      ],
      REGULAR,
    );
    expect(bill.lines.map((l) => [l.description, l.quantity])).toEqual([
      ["Latte (Large)", "3"],
      ["Latte (Large)", "1.5"],
    ]);
    expectServerAccepts(bill, REGULAR);
  });

  it("bills an open item (not on the menu) as a manual line and carries cess on catalog lines only", () => {
    const bill = computeOrderBill(
      [
        item({ product_id: null, name: "Birthday cake cutting", unit_price_paise: 10000, gst_rate: 18, price_includes_tax: false, hsn_code: null, unit_code: "NOS" }),
        item({ product_id: P_SANDWICH, name: "Aerated drink", unit_price_paise: 6000, gst_rate: 40, cess_rate: 0, hsn_code: "22021010" }),
      ],
      REGULAR,
    );
    expect(bill.lines[0]).toMatchObject({ product_id: null, gst_rate: 18, price_includes_tax: false, cess_rate: 0, hsn_code: null, unit_code: "NOS" });
    expect(bill.totals.taxablePaise).toBe(10000 + 4286);
    expectServerAccepts(bill, REGULAR);
  });

  it("leaves out void items and items waiting to be accepted", () => {
    const items = [
      item({ status: "void" }),
      item({ status: "pending" }),
      item({ status: "new", name: "Cold coffee", unit_price_paise: 15000 }),
      item({ status: "served", name: "Masala chai", unit_price_paise: 4000 }),
    ];
    const bill = computeOrderBill(items, REGULAR);
    expect(bill.lines.map((l) => l.description)).toEqual(["Cold coffee", "Masala chai"]);
    expect(bill.itemCount).toBe(2);
    expect(bill.totals.totalPaise).toBe(19000);
    expect(items.map(isBillableItem)).toEqual([false, false, true, true]);
    expectServerAccepts(bill, REGULAR);
  });

  it("gives an empty bill zero totals", () => {
    const bill = computeOrderBill([item({ status: "void" })], REGULAR);
    expect(bill.lines).toEqual([]);
    expect(bill.totals.totalPaise).toBe(0);
    expect(bill.itemCount).toBe(0);
  });

  it("keeps descriptions within 200 characters", () => {
    const long = "Very long dish name ".repeat(15).trim();
    const bill = computeOrderBill(
      [item({ name: long }), item({ name: long, is_comp: true }), item({ modifiers: [{ ...shot, name: "x".repeat(250) }] })],
      REGULAR,
    );
    expect(bill.lines.every((l) => l.description.length <= 200)).toBe(true);
    expect(bill.lines[1].description.endsWith(" (complimentary)")).toBe(true);
    expectServerAccepts(bill, REGULAR);
  });
});

describe("computeOrderBill: free dishes", () => {
  it("bills a comped dish as one ₹0 line without its add-ons and reports what it was worth", () => {
    const brownie = item({ product_id: P_BROWNIE, name: "Brownie", unit_price_paise: 15000, modifiers: [{ ...shot, name: "Ice cream", price_paise: 5000 }], is_comp: true, quantity: 2 });
    const bill = computeOrderBill([cappuccinoWithShot(), brownie], REGULAR);
    expect(bill.lines.map((l) => l.description)).toEqual(["Cappuccino", "+ Extra shot", "Brownie (complimentary)"]);
    expect(bill.lines[2]).toMatchObject({ product_id: null, unit_price_paise: 0, quantity: "2", gst_rate: 5, cess_rate: 0, unit_code: "PCS" });
    expect(bill.sources[2]).toEqual({ kind: "comp", itemId: brownie.id });
    expect(bill.compCount).toBe(1);
    expect(bill.compValuePaise).toBe(2 * (15000 + 5000));
    expect(bill.subtotalPaise).toBe(44000);
    expect(bill.totals.totalPaise).toBe(44000);
    expect(bill.itemCount).toBe(2);
    expectServerAccepts(bill, REGULAR);
  });

  it("posts a bill where everything is free", () => {
    const bill = computeOrderBill([item({ is_comp: true })], REGULAR);
    expect(bill.totals.totalPaise).toBe(0);
    expect(bill.lines).toHaveLength(1);
    expectServerAccepts(bill, REGULAR);
  });

  it("gives a free dish no share of the discount", () => {
    const bill = computeOrderBill([sandwich(), item({ is_comp: true })], { ...REGULAR, discount: { kind: "amount", paise: 5000 } });
    expect(bill.lines.map((l) => l.discount_paise)).toEqual([5000, 0]);
    expectServerAccepts(bill, REGULAR);
  });
});

describe("computeOrderBill: discount", () => {
  const order = () => [cappuccinoWithShot(), sandwich()];

  it("spreads a fixed discount over the food lines in proportion, add-ons included", () => {
    const opts: OrderBillOptions = { ...REGULAR, discount: { kind: "amount", paise: 5000 } };
    const bill = computeOrderBill(order(), opts);
    // weights 36000 / 8000 / 20000 → 2812.5 / 625 / 1562.5; the odd paisa goes to the first line.
    expect(bill.lines.map((l) => l.discount_paise)).toEqual([2813, 625, 1562]);
    expect(bill.discountPaise).toBe(5000);
    expect(bill.totals.discountPaise).toBe(5000);
    expect(bill.subtotalPaise).toBe(64000);
    expectServerAccepts(bill, opts);
  });

  it("applies a percentage of the food value", () => {
    const opts: OrderBillOptions = { ...REGULAR, discount: { kind: "percent", percent: 10 } };
    const bill = computeOrderBill(order(), opts);
    expect(bill.lines.map((l) => l.discount_paise)).toEqual([3600, 800, 2000]);
    expect(bill.discountPaise).toBe(6400);
    expectServerAccepts(bill, opts);
  });

  it("never discounts more than the food value", () => {
    const opts: OrderBillOptions = { ...REGULAR, discount: { kind: "amount", paise: 999_999 } };
    const bill = computeOrderBill([sandwich()], opts);
    expect(bill.discountPaise).toBe(20000);
    expect(bill.totals.totalPaise).toBe(0);
    expectServerAccepts(bill, opts);
    const pct = computeOrderBill([sandwich()], { ...REGULAR, discount: { kind: "percent", percent: 250 } });
    expect(pct.discountPaise).toBe(20000);
  });

  it("ignores an unreadable discount", () => {
    const bill = computeOrderBill([sandwich()], { ...REGULAR, discount: { kind: "amount", paise: -500 } });
    expect(bill.discountPaise).toBe(0);
  });

  it("keeps the bill discount at zero so the engine never spreads it onto the service charge", () => {
    const opts: OrderBillOptions = { ...REGULAR, discount: { kind: "percent", percent: 10 }, serviceChargePercent: 10 };
    const bill = computeOrderBill(order(), opts);
    expect(bill.computed.lines.every((l) => l.billDiscountPaise === 0)).toBe(true);
    expect(bill.lines[bill.lines.length - 1].discount_paise).toBe(0);
  });
});

describe("computeOrderBill: service charge", () => {
  it("charges the percentage on the discounted taxable food value, taxed and before tax", () => {
    const opts: OrderBillOptions = { ...REGULAR, discount: { kind: "percent", percent: 10 }, serviceChargePercent: 10 };
    const bill = computeOrderBill([cappuccinoWithShot(), sandwich()], opts);
    // Taxable after 10% off: 308.58 + 68.58 + 180.00 = 557.16 → 10% = 55.72 (CGST = SGST halves backed out of the food).
    expect(bill.serviceChargePaise).toBe(5572);
    expect(bill.lines[bill.lines.length - 1]).toEqual({
      product_id: null,
      description: "Service charge (10%)",
      hsn_code: SERVICE_CHARGE_SAC,
      quantity: "1",
      unit_code: "NOS",
      unit_price_paise: 5572,
      price_includes_tax: false,
      discount_paise: 0,
      gst_rate: DEFAULT_SERVICE_CHARGE_GST_RATE,
      cess_rate: 0,
    });
    expect(bill.sources[bill.sources.length - 1]).toEqual({ kind: "service_charge", itemId: null });
    // 324 + 72 + 189 (sandwich with GST) + 58.50 (service charge with GST) = 643.50 → rounded to 644.
    expect(bill.totals).toEqual({
      subtotalPaise: 64000 + 5572,
      discountPaise: 6400,
      taxablePaise: 61288,
      cgstPaise: 1531,
      sgstPaise: 1531,
      igstPaise: 0,
      cessPaise: 0,
      roundOffPaise: 50,
      totalPaise: 64400,
    });
    expect(bill.subtotalPaise).toBe(64000);
    expectServerAccepts(bill, opts);
  });

  it("accepts a fractional percentage and another GST rate", () => {
    const opts: OrderBillOptions = { ...REGULAR, serviceChargePercent: "7.50", serviceChargeGstRate: 18 };
    const bill = computeOrderBill([sandwich()], opts);
    const line = bill.lines[1];
    expect(line.description).toBe("Service charge (7.5%)");
    expect(line.unit_price_paise).toBe(1500);
    expect(line.gst_rate).toBe(18);
    expectServerAccepts(bill, opts);
  });

  it("taxes the service charge like the bill's food: the highest GST rate among its paid dishes", () => {
    const opts: OrderBillOptions = { ...REGULAR, serviceChargePercent: 10 };
    const bill = computeOrderBill([sandwich(), mocktail()], opts);
    // Food 200 + 150 = 350 before tax → 10% = 35, taxed at the mocktail's 18%.
    expect(bill.serviceChargePaise).toBe(3500);
    expect(bill.lines[bill.lines.length - 1]).toMatchObject({ description: "Service charge (10%)", gst_rate: 18, hsn_code: SERVICE_CHARGE_SAC });
    // 10 (sandwich) + 27 (mocktail) + 6.30 (service charge).
    expect(bill.taxPaise).toBe(4330);
    expectServerAccepts(bill, opts);

    // A free 18% dish does not set the rate.
    const comped = computeOrderBill([sandwich(), mocktail({ is_comp: true })], opts);
    expect(comped.lines[comped.lines.length - 1]).toMatchObject({ description: "Service charge (10%)", gst_rate: 5 });
    expectServerAccepts(comped, opts);

    // Every dish at 0%: so is the service charge.
    const exempt = computeOrderBill([sandwich({ gst_rate: "0.00" })], opts);
    expect(exempt.lines[exempt.lines.length - 1]).toMatchObject({ description: "Service charge (10%)", gst_rate: 0 });
    expect(exempt.taxPaise).toBe(0);
    expectServerAccepts(exempt, opts);

    // A seller that does not charge GST bills it at 0 whatever the food.
    const noTax: OrderBillOptions = { ...opts, chargeTax: false };
    const plain = computeOrderBill([sandwich(), mocktail()], noTax);
    expect(plain.lines[plain.lines.length - 1]).toMatchObject({ gst_rate: 0, price_includes_tax: true });
    expectServerAccepts(plain, noTax);
  });

  it("follows each split bill's own dishes", () => {
    const opts: OrderBillOptions = { ...REGULAR, serviceChargePercent: 10, discount: { kind: "percent", percent: 10 } };
    const items = [cappuccinoWithShot(), mocktail({ bill_no: 2 })];
    const rateOf = (bill: OrderBill) => bill.lines[bill.lines.length - 1].gst_rate;
    const one = computeOrderBill(items, { ...opts, billNo: 1 });
    const two = computeOrderBill(items, { ...opts, billNo: 2 });
    expect(rateOf(one)).toBe(5);
    expect(rateOf(two)).toBe(18);
    expect(rateOf(computeOrderBill(items, opts))).toBe(18);
    expectServerAccepts(one, opts);
    expectServerAccepts(two, opts);
  });

  it("falls back to 5% for a bill without a paid dish", () => {
    expect(serviceChargeGstRateFor([])).toBe(DEFAULT_SERVICE_CHARGE_GST_RATE);
    expect(serviceChargeGstRateFor([{ gst_rate: 18, is_comp: true }])).toBe(DEFAULT_SERVICE_CHARGE_GST_RATE);
    expect(serviceChargeGstRateFor([{ gst_rate: "5.00", is_comp: false }, { gst_rate: "40.00", is_comp: false }])).toBe(40);
    expect(serviceChargeGstRateFor([{ gst_rate: "0", is_comp: false }, { gst_rate: 18, is_comp: true }])).toBe(0);
  });

  it("adds nothing when the service charge is off, or there is nothing to charge it on", () => {
    expect(computeOrderBill([sandwich()], { ...REGULAR, serviceChargePercent: 0 }).lines).toHaveLength(1);
    const comped = computeOrderBill([item({ is_comp: true })], { ...REGULAR, serviceChargePercent: 10 });
    expect(comped.serviceChargePaise).toBe(0);
    expect(comped.lines).toHaveLength(1);
  });
});

describe("computeOrderBill: sellers that do not charge GST", () => {
  for (const scheme of ["composition", "unregistered"] as const) {
    it(`${scheme}: manual lines use GST 0 and tax-inclusive prices, catalog lines keep their snapshot`, () => {
      const opts = orderBillOptions(
        { discount: { kind: "amount", paise: 1000 }, service_charge_percent: 5 },
        { gst_scheme: scheme, round_off_enabled: false },
      );
      expect(opts.chargeTax).toBe(false);
      const bill = computeOrderBill(
        [
          cappuccinoWithShot(),
          sandwich(),
          item({ product_id: null, name: "Open item", unit_price_paise: 5000, gst_rate: 18, price_includes_tax: false, unit_code: "NOS" }),
          item({ is_comp: true, name: "Cookie" }),
        ],
        opts,
      );
      const manual = bill.lines.filter((l) => l.product_id === null);
      expect(manual.length).toBe(4); // add-on, open item, comp, service charge
      expect(manual.every((l) => l.gst_rate === 0 && l.price_includes_tax && l.cess_rate === 0)).toBe(true);
      expect(bill.lines[0]).toMatchObject({ product_id: P_CAPPUCCINO, gst_rate: 5, price_includes_tax: true });
      expect(bill.lines[2]).toMatchObject({ product_id: P_SANDWICH, gst_rate: 5, price_includes_tax: false });
      expect(bill.taxPaise).toBe(0);
      // Food 440 + 200 + 50 = 690, minus 10 = 680; 5% service = 34 → 714.
      expect(bill.serviceChargePaise).toBe(3400);
      expect(bill.totals.totalPaise).toBe(71400);
      expectServerAccepts(bill, opts);
    });
  }
});

describe("computeOrderBill: split bills", () => {
  const items = () => [cappuccinoWithShot(), sandwich({ bill_no: 2 }), item({ status: "void", bill_no: 3 })];

  it("bills only the items on the chosen bill", () => {
    const one = computeOrderBill(items(), { ...REGULAR, billNo: 1 });
    const two = computeOrderBill(items(), { ...REGULAR, billNo: 2 });
    expect(one.lines.map((l) => l.description)).toEqual(["Cappuccino", "+ Extra shot"]);
    expect(two.lines.map((l) => l.description)).toEqual(["Paneer Sandwich"]);
    expect(computeOrderBill(items(), { ...REGULAR, billNo: 3 }).lines).toEqual([]);
    expect(billNumbers(items())).toEqual([1, 2]);
  });

  it("shares a fixed discount between the bills so the parts add up to the order's discount", () => {
    const base: OrderBillOptions = { ...REGULAR, discount: { kind: "amount", paise: 10001 } };
    const one = computeOrderBill(items(), { ...base, billNo: 1 });
    const two = computeOrderBill(items(), { ...base, billNo: 2 });
    // 44000 : 20000 → 6875.6875 : 3125.3125
    expect(one.discountPaise).toBe(6876);
    expect(two.discountPaise).toBe(3125);
    expect(one.discountPaise + two.discountPaise).toBe(10001);
    expect(computeOrderBill(items(), base).discountPaise).toBe(10001);
    expectServerAccepts(one, base);
    expectServerAccepts(two, base);
  });

  it("applies a percentage discount and the service charge to each bill on its own", () => {
    const base: OrderBillOptions = { ...REGULAR, discount: { kind: "percent", percent: 10 }, serviceChargePercent: 10 };
    const one = computeOrderBill(items(), { ...base, billNo: 1 });
    const two = computeOrderBill(items(), { ...base, billNo: 2 });
    expect(one.discountPaise).toBe(4400);
    expect(two.discountPaise).toBe(2000);
    expect(two.serviceChargePaise).toBe(1800);
    expectServerAccepts(one, base);
    expectServerAccepts(two, base);
  });
});

describe("computeOrderBill: tax position and rounding", () => {
  it("charges IGST for an inter-state supply", () => {
    const opts: OrderBillOptions = { ...REGULAR, isInterState: true };
    const bill = computeOrderBill([sandwich()], opts);
    expect(bill.totals).toMatchObject({ cgstPaise: 0, sgstPaise: 0, igstPaise: 1000, totalPaise: 21000 });
    expectServerAccepts(bill, opts);
  });

  it("rounds the total to the rupee only when the business rounds off", () => {
    const items = [item({ product_id: P_SANDWICH, name: "Cookie", unit_price_paise: 3333, price_includes_tax: false, quantity: 3 })];
    const exact = computeOrderBill(items, { chargeTax: true, roundOff: false });
    expect(exact.totals).toMatchObject({ taxablePaise: 9999, cgstPaise: 250, sgstPaise: 250, roundOffPaise: 0, totalPaise: 10499 });
    const rounded = computeOrderBill(items, { chargeTax: true, roundOff: true });
    expect(rounded.totals).toMatchObject({ roundOffPaise: 1, totalPaise: 10500 });
    expectServerAccepts(exact, { chargeTax: true, roundOff: false });
    expectServerAccepts(rounded, { chargeTax: true, roundOff: true });
  });

  it("matches the server for many mixed orders (parity sweep)", () => {
    const prices = [100, 999, 4550, 18000, 33333];
    const rates = [0, 5, 18];
    for (const price of prices) {
      for (const rate of rates) {
        for (const inclusive of [true, false]) {
          const items = [
            item({ unit_price_paise: price, gst_rate: rate, price_includes_tax: inclusive, quantity: "1.5", modifiers: [shot, oatMilk] }),
            sandwich({ quantity: 3, bill_no: 2 }),
            item({ is_comp: true }),
            item({ status: "void" }),
          ];
          for (const opts of [
            { chargeTax: true, roundOff: true, discount: { kind: "percent", percent: 12.5 }, serviceChargePercent: 7.5 },
            { chargeTax: true, roundOff: false, discount: { kind: "amount", paise: 777 }, serviceChargePercent: 0 },
            { chargeTax: false, roundOff: true, discount: null, serviceChargePercent: 10 },
          ] satisfies OrderBillOptions[]) {
            for (const billNo of [null, 1, 2]) {
              expectServerAccepts(computeOrderBill(items, { ...opts, billNo }), opts);
            }
          }
        }
      }
    }
  });
});

describe("computeOrderBill: seeded random orders", () => {
  it("always produces a payload the server accepts, and split shares add up to the order discount", () => {
    let seed = 20261208;
    const rnd = (n: number) => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed % n;
    };
    const rates = [0, 5, 18, 40];
    const statuses = ["new", "sent", "preparing", "ready", "served", "void", "pending"] as const;
    for (let run = 0; run < 250; run++) {
      const items = Array.from({ length: 1 + rnd(8) }, () => {
        const open = rnd(5) === 0;
        return item({
          product_id: open ? null : P_SANDWICH,
          unit_code: open ? "NOS" : "PCS",
          unit_price_paise: rnd(12) === 0 ? 0 : 1 + rnd(99_999),
          gst_rate: rates[rnd(rates.length)],
          cess_rate: open ? 0 : [0, 0, 12][rnd(3)],
          price_includes_tax: rnd(2) === 0,
          quantity: String((1 + rnd(5000)) / 1000),
          modifiers: open ? [] : [[], [shot], [shot, oatMilk, lessSugar]][rnd(3)],
          status: statuses[rnd(statuses.length)],
          bill_no: 1 + rnd(3),
          is_comp: rnd(6) === 0,
        });
      });
      const discounts = [null, { kind: "amount", paise: rnd(60_000) }, { kind: "percent", percent: rnd(10_001) / 100 }] as const;
      const opts: OrderBillOptions = {
        chargeTax: rnd(4) !== 0,
        roundOff: rnd(2) === 0,
        isInterState: rnd(6) === 0,
        discount: discounts[rnd(discounts.length)],
        serviceChargePercent: [0, 5, 7.5, 10][rnd(4)],
      };
      const whole = computeOrderBill(items, opts);
      let splitDiscount = 0;
      for (const billNo of [null, 1, 2, 3]) {
        const bill = billNo === null ? whole : computeOrderBill(items, { ...opts, billNo });
        if (billNo !== null) splitDiscount += bill.discountPaise;
        expect(bill.lines.length).toBe(bill.sources.length);
        expect(bill.discountPaise).toBe(bill.lines.reduce((s, l) => s + l.discount_paise, 0));
        if (bill.lines.length > 0) expectServerAccepts(bill, opts);
      }
      if (opts.discount?.kind !== "percent") expect(splitDiscount).toBe(whole.discountPaise);
    }
  });
});

describe("labels used on bills and tickets", () => {
  it("names a dish with its size once", () => {
    expect(itemDisplayName({ name: " Latte ", variant_label: "Large" })).toBe("Latte (Large)");
    expect(itemDisplayName({ name: "Latte (Large)", variant_label: "large" })).toBe("Latte (Large)");
    expect(itemDisplayName({ name: "Espresso", variant_label: null })).toBe("Espresso");
  });

  it("calls an order by its table or token, without doubling the word Table", () => {
    expect(orderTitle({ order_type: "dine_in", order_no: 3, table_name: "T4" })).toBe("Table T4");
    expect(orderTitle({ order_type: "dine_in", order_no: 3, table_name: "Table 4" })).toBe("Table 4");
    expect(orderTitle({ order_type: "dine_in", order_no: 3, table_name: "Tablet corner" })).toBe("Table Tablet corner");
    expect(orderTitle({ order_type: "takeaway", order_no: 12 })).toBe("Token 12");
    expect(orderTitle({ order_type: "delivery", order_no: 7, table_name: null })).toBe("Delivery #7");
  });
});

describe("orderBillOptions", () => {
  it("uses the server's tax position for a regular business", () => {
    expect(
      orderBillOptions({ discount: null, service_charge_percent: 10 }, { gst_scheme: "regular", round_off_enabled: true }, { billNo: 2 }),
    ).toEqual({ chargeTax: true, roundOff: true, isInterState: false, discount: null, serviceChargePercent: 10, billNo: 2 });
  });
});
