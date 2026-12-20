import { describe, expect, it } from "vitest";
import { buildBillSale, planBill, type BillContext, type BillLine } from "./bill";
import { cancellationChargeLine, nothingLeftAfter, quantityToBill, shipToGroups, type LineLeft } from "./sales-order";

const rajasthan: BillContext = {
  business: { gst_scheme: "regular", gstin: "08AABCS1234M1ZC", round_off_enabled: true },
  outlet: { gstin: null, state_code: "08" },
};

const line = (over: Partial<BillLine>): BillLine => ({
  product_id: null,
  description: "Item",
  hsn_code: null,
  quantity: "1",
  unit_code: "PCS",
  unit_price_paise: 0,
  price_includes_tax: true,
  gst_rate: 18,
  ...over,
});

const left = (over: Partial<LineLeft>): LineLeft => ({
  line_no: 1,
  item_id: "i1",
  ordered: 1,
  delivered: 0,
  remaining: 1,
  ship_to_customer_id: null,
  ship_to_state: null,
  ...over,
});

describe("sales order in parts (D07, D12)", () => {
  const lines = [
    left({ line_no: 1, ordered: 180, remaining: 180, ship_to_customer_id: "hq", ship_to_state: "08" }),
    left({ line_no: 2, ordered: 100, remaining: 100, ship_to_customer_id: "branch", ship_to_state: "06" }),
    left({ line_no: 3, ordered: 20, remaining: 20, ship_to_customer_id: "hq", ship_to_state: "08" }),
  ];

  it("groups what is left by place: Jaipur HQ (lines 1, 3), Gurugram branch (line 2)", () => {
    expect(shipToGroups(lines).map((g) => [g.customerId, g.state, g.lineNos])).toEqual([
      ["hq", "08", [1, 3]],
      ["branch", "06", [2]],
    ]);
    expect(shipToGroups([{ ...lines[1], remaining: 0 }])).toEqual([]);
  });

  it("bills what is left by default and knows when nothing remains", () => {
    expect(quantityToBill({ line_no: 2, quantity: "100" }, [{ ...lines[1], delivered: 0, remaining: 100 }])).toBe("100");
    expect(quantityToBill({ line_no: 1, quantity: "60" }, [left({ line_no: 1, ordered: 60, delivered: 40, remaining: 20 })])).toBe("20");
    expect(quantityToBill({ line_no: 1, quantity: "1.5" }, [])).toBe("1.5");
    expect(nothingLeftAfter(lines, new Map([[1, 180], [3, 20]]))).toBe(false);
    expect(nothingLeftAfter(lines, new Map([[1, 180], [2, 100], [3, 20]]))).toBe(true);
    // A cake that came out heavier still counts as delivered.
    expect(nothingLeftAfter([left({ ordered: 1.5, remaining: 1.5 })], new Map([[1, 1.6]]))).toBe(true);
  });

  it("invoice B to the Haryana branch's GSTIN is IGST: ₹85,000 + ₹4,250", () => {
    const plan = planBill(
      rajasthan,
      { supply_kind: "goods", customer_gstin: "06AAACA1111B1ZU" },
      [line({ description: "Assorted box", quantity: "100", unit_price_paise: 850_00, price_includes_tax: false, gst_rate: 5 })],
      0,
      { deliveryStateCode: "06" },
    );
    expect(plan.placeOfSupply).toBe("06");
    expect(plan.interState).toBe(true);
    expect(plan.totals.igstPaise).toBe(4250_00);
    expect(plan.totals.totalPaise).toBe(89250_00);
    expect(plan.supplyType).toBe("b2b");
  });
});

describe("pre-order bill with an old item in exchange, at another outlet (D16)", () => {
  it("exchange ₹4,000 first, the advance ₹44,480, ₹5,520 left to give back; taxable stays ₹41,084.74", () => {
    const ctx: BillContext = { business: { gst_scheme: "regular", gstin: "32AABCH1234M1ZC", round_off_enabled: true }, outlet: { gstin: null, state_code: "32" } };
    const lines = [
      line({ description: "Fridge RF-520", unit_price_paise: 44990_00, meta: { sales_order_id: "o1", sales_order_line_id: "l1" } }),
      line({ description: "Stabiliser", unit_price_paise: 3490_00, meta: { sales_order_id: "o1", sales_order_line_id: "l2" } }),
    ];
    const plan = planBill(ctx, { supply_kind: "goods", customer_gstin: null }, lines, 50000_00, { exchangePaise: 4000_00 });
    expect(plan.totals.totalPaise).toBe(48480_00);
    // CGST = SGST in equal halves (gst wave 2): ₹48,480 with 18 % in it = 41,084.74 + 3,697.63 + 3,697.63.
    expect(plan.totals.taxablePaise).toBe(4108474);
    expect(plan.advancePaise).toBe(44480_00);
    expect(plan.balancePaise).toBe(0);
    expect(plan.extraPaise).toBe(5520_00);

    const sale = buildBillSale({
      plan,
      order: {
        kind: "preorder",
        order_no: 7,
        outlet_id: "kochi",
        customer_id: null,
        customer_name: "Rahim",
        customer_phone: null,
        customer_gstin: null,
        customer_address: null,
      },
      lines,
      clientUuid: "c1",
      advanceReference: "RV/2627/00002",
      balancePayments: [],
      notifyWhatsapp: false,
      outletId: "thrissur",
      exchange: { amountPaise: 4000_00, description: "Old fridge" },
    });
    expect(sale.outlet_id).toBe("thrissur");
    expect(sale.payments.map((p) => [p.mode, p.amount_paise])).toEqual([
      ["exchange", 4000_00],
      ["advance", 44480_00],
    ]);
    expect(sale.payments[0].details).toMatchObject({ description: "Old fridge", kind: "item", seller_name: "Rahim" });
    expect(sale.lines.map((l) => l.meta)).toEqual([
      { sales_order_id: "o1", sales_order_line_id: "l1" },
      { sales_order_id: "o1", sales_order_line_id: "l2" },
    ]);
  });
});

describe("cancellation charge kept from an advance (D04)", () => {
  it("a booking's charge is taxed like the service: 5 %, SAC 996331; dinner + charge = ₹9,450, ₹1,050 back", () => {
    const charge = cancellationChargeLine(
      { id: "b1", kind: "booking", supply_kind: "service", service_gst_rate: 5 },
      [{ hsn_code: "996331", gst_rate: 5 }],
      2100_00,
      "appr-1",
      "996331",
    );
    expect(charge).toMatchObject({ description: "Booking cancellation charge", hsn_code: "996331", gst_rate: 5, unit_price_paise: 2100_00 });
    expect(charge.meta).toEqual({ sales_order_id: "b1", kind: "cancellation_charge", approval_id: "appr-1" });
    const mp: BillContext = { business: { gst_scheme: "regular", gstin: "23AABCG1234H1Z7", round_off_enabled: true }, outlet: { gstin: null, state_code: "23" } };
    const plan = planBill(mp, { supply_kind: "service", customer_gstin: "23AAFFJ5678K1Z2" }, [line({ description: "Dinner", unit_price_paise: 7350_00, gst_rate: 5 }), charge], 10500_00);
    expect(plan.totals.taxablePaise).toBe(9000_00);
    expect(plan.totals.cgstPaise + plan.totals.sgstPaise).toBe(450_00);
    expect(plan.advancePaise).toBe(9450_00);
    expect(plan.extraPaise).toBe(1050_00);
  });

  it("a goods order's charge takes the highest rate on the order and that line's HSN", () => {
    const charge = cancellationChargeLine(
      { id: "o2", kind: "preorder", supply_kind: "goods", service_gst_rate: 0 },
      [
        { hsn_code: "1905", gst_rate: 5 },
        { hsn_code: "8418", gst_rate: 18 },
      ],
      500_00,
      null,
      "996331",
    );
    expect(charge).toMatchObject({ description: "Order cancellation charge", hsn_code: "8418", gst_rate: 18 });
    expect(charge.meta).toEqual({ sales_order_id: "o2", kind: "cancellation_charge" });
  });
});
