import { describe, expect, it } from "vitest";
import { buildKotView, type KotInput } from "@/lib/orders/kot";
import { computeOrderBill, orderBillOptions, type BillItem } from "@/lib/restaurant/bill";
import type { OrderMenu } from "@/lib/restaurant/types";
import { invoiceOperatorNote, operatorTaxNote } from "./gst";
import {
  EMPTY_PAYOUT,
  estimateDeductions,
  expectedNet,
  matchPayout,
  parseStatementLines,
  payoutDifference,
  summariseMatch,
  totalDeductions,
} from "./payout";
import { applyChannelPricing, channelPrice, markedUpPaise, priceDifferenceText } from "./prices";
import type { PayoutOrder } from "./types";

function item(over: Partial<BillItem> & Pick<BillItem, "id">): BillItem {
  return {
    product_id: `p-${over.id}`,
    name: `Dish ${over.id}`,
    unit_price_paise: 100_00,
    price_includes_tax: false,
    gst_rate: 5,
    cess_rate: 0,
    hsn_code: "996331",
    unit_code: "NOS",
    quantity: 1,
    modifiers: [],
    status: "sent",
    bill_no: 1,
    is_comp: false,
    ...over,
  };
}

describe("app prices", () => {
  it("marks up and rounds to the rupee like the database", () => {
    expect(markedUpPaise(320_00, 15)).toBe(368_00);
    expect(markedUpPaise(179_00, 15)).toBe(206_00);
    expect(markedUpPaise(100_00, 12.5)).toBe(113_00); // 112.5 rounds up
    expect(markedUpPaise(99_50, 0)).toBe(99_50);
    expect(markedUpPaise(250_00, null)).toBe(250_00);
  });

  it("an exact app price wins; shelf goods keep their price unless listed", () => {
    const pricing = { markupPercent: 15, prices: new Map([["biryani", 369_00]]) };
    expect(channelPrice(320_00, "biryani", pricing)).toBe(369_00);
    expect(channelPrice(179_00, "roll", pricing)).toBe(206_00);
    expect(channelPrice(45_00, "cola", pricing, true)).toBe(45_00);
    expect(priceDifferenceText(320_00, 369_00)).toBe("+15.3%");
    expect(priceDifferenceText(320_00, 320_00)).toBeNull();
  });

  it("prices the order screen's menu for the app: dishes, sizes and add-ons", () => {
    const menu: OrderMenu = {
      today: "2026-12-19",
      categories: [
        {
          id: "c1",
          name: "Mains",
          dishes: [
            {
              id: "latte", name: "Latte", description: null, category_id: "c1", food_type: "veg", image_path: null, station_id: null,
              sale_price_paise: 0, from_price_paise: 150_00, price_includes_tax: true, gst_rate: 5, unit_code: "NOS", has_variants: true,
              variants: [
                { id: "reg", variant_label: "Regular", name: "Latte", sale_price_paise: 150_00, price_includes_tax: true, gst_rate: 5, sold_out: false, stock: null },
                { id: "lg", variant_label: "Large", name: "Latte", sale_price_paise: 190_00, price_includes_tax: true, gst_rate: 5, sold_out: false, stock: null },
              ],
              modifier_group_ids: ["g"], sold_out: false, stock: null, menu_sort: 0,
            },
          ],
        },
      ],
      modifier_groups: [{ id: "g", name: "Milk", min_select: 0, max_select: 1, modifiers: [{ id: "oat", name: "Oat milk", price_paise: 40_00 }, { id: "none", name: "No sugar", price_paise: 0 }] }],
    };
    const priced = applyChannelPricing(menu, { markupPercent: 10, prices: new Map([["lg", 200_00]]) });
    const latte = priced.categories[0].dishes[0];
    expect(latte.variants.map((v) => v.sale_price_paise)).toEqual([165_00, 200_00]);
    expect(latte.from_price_paise).toBe(165_00);
    expect(priced.modifier_groups[0].modifiers.map((m) => m.price_paise)).toEqual([44_00, 0]);
    // The original menu is untouched.
    expect(menu.categories[0].dishes[0].variants[0].sale_price_paise).toBe(150_00);
  });
});

describe("app order bill: section 9(5) and charges", () => {
  const swiggyOrder = { discount: null, service_charge_percent: 0, tax_by_operator: true, packing_charge_paise: 20_00, delivery_charge_paise: 0 };
  const business = { gst_scheme: "regular" as const, round_off_enabled: true };

  it("no GST on dishes, add-ons, free dishes and the packing charge; packed goods keep their GST", () => {
    const bill = computeOrderBill(
      [
        item({ id: "biryani", unit_price_paise: 369_00, quantity: 2, modifiers: [{ modifier_id: "m", group_id: "g", name: "Extra raita", price_paise: 23_00 }] }),
        item({ id: "jamun", unit_price_paise: 69_00, is_comp: true }),
        item({ id: "cola", unit_price_paise: 45_00, gst_rate: 40, hsn_code: "2202", unit_code: "PCS", price_includes_tax: true, is_shelf: true, status: "served" }),
      ],
      orderBillOptions(swiggyOrder, business),
    );
    expect(bill.lines.map((l) => [l.description, l.gst_rate])).toEqual([
      ["Dish biryani", 0],
      ["+ Extra raita", 0],
      ["Dish jamun (complimentary)", 0],
      ["Dish cola", 40],
      ["Packing charge", 0],
    ]);
    expect(bill.operatorTaxed).toEqual([true, true, true, false, true]);
    // 2 × (369 + 23) + 45 + 20; only the cola carries GST (₹12.86 inside its price).
    expect(bill.totals.totalPaise).toBe(784_00 + 45_00 + 20_00);
    expect(bill.totals.cgstPaise + bill.totals.sgstPaise).toBe(12_86);
    expect(bill.chargesPaise).toBe(20_00);
  });

  it("an own delivery: delivery charge taxed with the food (₹970 + ₹30 + 5% = ₹1,050), not discounted", () => {
    const items = [
      item({ id: "thali", unit_price_paise: 220_00, quantity: 2 }),
      item({ id: "pbm", unit_price_paise: 260_00 }),
      item({ id: "roti", unit_price_paise: 25_00, quantity: 6 }),
      item({ id: "jamun", unit_price_paise: 60_00, quantity: 2 }),
    ];
    const opts = orderBillOptions({ discount: null, service_charge_percent: 0, delivery_charge_paise: 30_00 }, business);
    expect(opts).toMatchObject({ deliveryChargePaise: 30_00 });
    expect(opts).not.toHaveProperty("taxByOperator");
    const bill = computeOrderBill(items, opts);
    expect(bill.lines.at(-1)).toMatchObject({ description: "Delivery charge", unit_price_paise: 30_00, gst_rate: 5, hsn_code: "996331", price_includes_tax: false, discount_paise: 0 });
    expect(bill.sources.at(-1)).toEqual({ kind: "charge", itemId: null });
    expect(bill.operatorTaxed.every((t) => !t)).toBe(true);
    expect(bill.totals.totalPaise).toBe(1050_00);

    const discounted = computeOrderBill(items, { ...opts, discount: { kind: "percent", percent: 10 } });
    expect(discounted.lines.at(-1)?.discount_paise).toBe(0);
    expect(discounted.discountPaise).toBe(97_00);
  });

  it("charges go on the first split bill only, and follow a GST-inclusive menu", () => {
    const items = [
      item({ id: "a", unit_price_paise: 105_00, price_includes_tax: true, bill_no: 2 }),
      item({ id: "b", unit_price_paise: 210_00, price_includes_tax: true, bill_no: 3 }),
    ];
    const opts = orderBillOptions({ discount: null, service_charge_percent: 0, packing_charge_paise: 10_00 }, business);
    const two = computeOrderBill(items, { ...opts, billNo: 2 });
    const three = computeOrderBill(items, { ...opts, billNo: 3 });
    expect(two.chargesPaise).toBe(10_00);
    expect(two.lines.at(-1)).toMatchObject({ description: "Packing charge", price_includes_tax: true });
    expect(two.totals.totalPaise).toBe(115_00);
    expect(three.chargesPaise).toBe(0);
    expect(three.totals.totalPaise).toBe(210_00);
    const whole = computeOrderBill(items, opts);
    expect(whole.totals.totalPaise).toBe(325_00);
  });

  it("no charge line on an empty bill", () => {
    const bill = computeOrderBill([], orderBillOptions(swiggyOrder, business));
    expect(bill.lines).toEqual([]);
    expect(bill.chargesPaise).toBe(0);
  });
});

describe("payouts", () => {
  // C11: orders ₹1,20,000; commission 22% + 18% GST; gateway 1.8% + GST; TDS 0.1%; ads ₹3,000 + GST; compensation ₹450.
  const statement = {
    ...EMPTY_PAYOUT,
    orders_gross_paise: 120_000_00,
    commission_paise: 26_400_00,
    commission_gst_paise: 4_752_00,
    pg_fee_paise: 2_160_00,
    pg_fee_gst_paise: 388_80,
    tds_paise: 120_00,
    ads_paise: 3_000_00,
    ads_gst_paise: 540_00,
    compensation_paise: 450_00,
    net_paid_paise: 83_089_20,
  };

  it("works out the net the app should pay: ₹83,089.20", () => {
    expect(totalDeductions(statement)).toBe(37_360_80);
    expect(expectedNet(statement)).toBe(83_089_20);
    expect(payoutDifference(statement)).toBe(0);
    expect(payoutDifference({ ...statement, net_paid_paise: 83_000_00 })).toBe(-89_20);
  });

  it("estimates deductions from the commission %", () => {
    expect(estimateDeductions(120_000_00, 22)).toEqual({ commission_paise: 26_400_00, commission_gst_paise: 4_752_00, tds_paise: 120_00 });
  });

  it("reads pasted statement lines in any common shape", () => {
    const { lines, skipped } = parseStatementLines(
      ["Order ID\tDate\tAmount", "123456789\t02-Mar\t1,009.00", "#987654321, 2 Mar, ₹ 640.50", "555000111;-150", "", "Total 3,000"].join("\n"),
    );
    expect(lines).toEqual([
      { ref: "123456789", amountPaise: 1009_00 },
      { ref: "987654321", amountPaise: 640_50 },
      { ref: "555000111", amountPaise: -150_00 },
    ]);
    expect(skipped).toBe(2);
  });

  it("matches orders by the app order number and lists what is missing, extra or different", () => {
    const ours: PayoutOrder[] = [
      { order_id: "o1", order_no: 1, order_date: "2026-12-19", outlet_id: "x", channel_order_ref: "111", status: "settled", total_paise: 500_00, expected_compensation_paise: 0, cancel_reason: null },
      { order_id: "o2", order_no: 2, order_date: "2026-12-19", outlet_id: "x", channel_order_ref: "222", status: "settled", total_paise: 300_00, expected_compensation_paise: 0, cancel_reason: null },
      { order_id: "o3", order_no: 3, order_date: "2026-12-19", outlet_id: "x", channel_order_ref: "333", status: "settled", total_paise: 200_00, expected_compensation_paise: 0, cancel_reason: null },
      { order_id: "o4", order_no: 4, order_date: "2026-12-19", outlet_id: "x", channel_order_ref: "444", status: "cancelled", total_paise: 0, expected_compensation_paise: 150_00, cancel_reason: "Cancelled by Swiggy" },
    ];
    const rows = matchPayout(ours, [
      { ref: "111", amountPaise: 500_00 },
      { ref: "#222", amountPaise: 280_00 },
      { ref: "444", amountPaise: 150_00 },
      { ref: "999", amountPaise: 90_00 },
    ]);
    expect(rows.map((r) => [r.ref, r.status, r.oursPaise, r.theirsPaise])).toEqual([
      ["111", "matched", 500_00, 500_00],
      ["222", "amount_differs", 300_00, 280_00],
      ["333", "missing_in_statement", 200_00, null],
      ["444", "matched", 150_00, 150_00],
      ["999", "not_ours", 0, 90_00],
    ]);
    expect(summariseMatch(rows)).toMatchObject({ matched: 2, differs: 1, missing: 1, notOurs: 1, oursPaise: 1000_00, compensationPaise: 150_00 });
  });
});

describe("app order KOT", () => {
  const input: KotInput = {
    order: { order_no: 7, order_type: "delivery", guests: null, note: null, customer_name: "Rahul", customer_phone: null, delivery_address: null },
    tableName: null,
    kot: { kot_no: 3, created_at: "2026-12-19T15:00:00.000Z" },
    items: [{ id: "i", name: "Chicken biryani", variant_label: null, quantity: 2, modifiers: [], note: null, status: "sent", station_id: null, product_id: "p", created_at: "2026-12-19T14:59:00.000Z" }],
    stations: new Map(),
    foodTypes: new Map(),
    staffName: null,
  };

  it("is called out by the app and its number, with the brand under it", () => {
    const view = buildKotView({ ...input, channel: { name: "Swiggy", ref: "123456789", brand: "Biryani Bros" } });
    expect(view.heading).toBe("SWIGGY 456789");
    expect(view.channelLine).toBe("Swiggy order 123456789 · Biryani Bros");
    expect(buildKotView({ ...input, channel: { name: "Zomato", ref: "Z77", brand: null } }).heading).toBe("ZOMATO Z77");
  });

  it("an ordinary delivery keeps its heading", () => {
    const view = buildKotView(input);
    expect(view.heading).toBe("DELIVERY #7");
    expect(view.channelLine).toBeNull();
  });
});

describe("section 9(5) notes", () => {
  it("says who pays the GST", () => {
    expect(operatorTaxNote({ name: "Swiggy", operatorGstin: "29AABCB1234C1ZT" })).toBe(
      "GST on food is paid by Swiggy (GSTIN 29AABCB1234C1ZT) under section 9(5) of the CGST Act.",
    );
    expect(invoiceOperatorNote({ tax_by_operator: true, channel_name: "Zomato", channel_order_ref: "Z77", operator_name: "Zomato Limited", operator_gstin: null })).toBe(
      "Zomato order Z77. GST on food is paid by Zomato Limited under section 9(5) of the CGST Act.",
    );
    expect(invoiceOperatorNote({ tax_by_operator: false, channel_name: null })).toBeNull();
    expect(invoiceOperatorNote({ tax_by_operator: false, channel_name: "ONDC", channel_order_ref: null })).toBe("ONDC order.");
  });
});
