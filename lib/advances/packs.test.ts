import { describe, expect, it } from "vitest";
import { formatINR } from "@/lib/money";
import { billLines, planBill, type BillContext, type BillLine } from "./bill";
import { orderEstimate } from "./money";
import { describeSplit, expandOrderPacks, packStock, splitBillPacks, splitQuantity, type PackMap } from "./packs";

const WIRE = "wire";
const coil = { unitCode: "ROL", factor: 90, pricePaise: 1850_00, autoPack: true };
const packs: PackMap = { [WIRE]: { baseUnit: "MTR", packs: [coil] } };

const item = (over: Record<string, unknown> = {}) => ({
  product_id: WIRE as string | null,
  description: "House wire 1.5 sq mm",
  hsn_code: "8544",
  quantity: "125",
  unit_code: "MTR",
  unit_price_paise: 22_00,
  price_includes_tax: false,
  gst_rate: 18,
  note: null as string | null,
  ship_to_state: null as string | null,
  ...over,
});

describe("splitQuantity", () => {
  it("125 m = 1 coil of 90 m + 35 m; 180 m = 2 coils; 35 m stays loose", () => {
    expect(splitQuantity("125", [coil], 22_00)).toEqual({ parts: [{ pack: coil, count: 1 }], rest: "35" });
    expect(splitQuantity("180", [coil], 22_00)).toEqual({ parts: [{ pack: coil, count: 2 }], rest: "0" });
    expect(splitQuantity("35", [coil], 22_00)).toBeNull();
  });

  it("bigger packs first; packs without 'full packs first', decimal lengths and dearer packs are left alone", () => {
    const box = { unitCode: "BOX", factor: 12, pricePaise: 100_00, autoPack: true };
    const ctn = { unitCode: "CTN", factor: 48, pricePaise: 380_00, autoPack: true };
    expect(splitQuantity("63", [box, ctn], 10_00)).toEqual({ parts: [{ pack: ctn, count: 1 }, { pack: box, count: 1 }], rest: "3" });
    expect(splitQuantity("125", [{ ...coil, autoPack: false }], 22_00)).toBeNull();
    expect(splitQuantity("125.5", [coil], 22_00)).toBeNull();
    // Agreed at ₹20 a metre: 90 m loose is ₹1,800, less than the ₹1,850 coil.
    expect(splitQuantity("125", [coil], 20_00)).toBeNull();
  });

  it("says what the length is billed as", () => {
    expect(describeSplit({ parts: [{ pack: coil, count: 1 }], rest: "35" }, "MTR", (p) => formatINR(p))).toBe(
      "1 coil of 90 mtr (₹1,850.00 each) + 35 mtr",
    );
  });
});

describe("expandOrderPacks (the order form and saveAdvanceOrderAction)", () => {
  it("a new order prices 125 m as the coil line just before 35 m", () => {
    const out = expandOrderPacks([item({ product_id: "cement", unit_code: "PCS", description: "Cement", quantity: "60" }), item()], packs);
    expect(out.map((l) => [l.description, l.quantity, l.unit_code, l.unit_price_paise])).toEqual([
      ["Cement", "60", "PCS", 22_00],
      ["House wire 1.5 sq mm (Coil of 90 mtr)", "1", "ROL", 1850_00],
      ["House wire 1.5 sq mm", "35", "MTR", 22_00],
    ]);
    // Saving the expanded order again changes nothing.
    expect(expandOrderPacks(out, packs)).toEqual(out);
  });

  it("D12: the order is ₹37,780 + 18 % = ₹44,580 (the two invoices together)", () => {
    const lines = expandOrderPacks(
      [
        item({ product_id: "cement", description: "Cement OPC 53", quantity: "60", unit_code: "PCS", unit_price_paise: 310_00 }),
        item(),
        item({ product_id: "sky", description: "Sky Blue 20 L", quantity: "2", unit_code: "PCS", unit_price_paise: 4380_00 }),
        item({ product_id: "putty", description: "Wall putty 40 kg", quantity: "10", unit_code: "PCS", unit_price_paise: 780_00 }),
      ],
      packs,
    );
    expect(orderEstimate(lines, { chargeTax: true, roundOff: true })).toBe(44580_00);
  });

  it("an exact number of coils leaves no loose line; the note moves onto the coil line", () => {
    const out = expandOrderPacks([item({ quantity: "180", note: "red" })], packs);
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ quantity: "2", unit_code: "ROL", note: "red" });
  });

  it("changing a saved order: coils join the coil line already there, or go at the end; a line is never emptied", () => {
    const saved = [item({ quantity: "1", unit_code: "ROL", unit_price_paise: 1850_00, description: "House wire (Coil of 90 mtr)" }), item({ product_id: "x", unit_code: "PCS" }), item({ quantity: "125" })];
    const out = expandOrderPacks(saved, packs, { append: true });
    expect(out.map((l) => [l.unit_code, l.quantity])).toEqual([
      ["ROL", "2"],
      ["PCS", "125"],
      ["MTR", "35"],
    ]);
    const exact = expandOrderPacks([item({ product_id: "x", unit_code: "PCS" }), item({ quantity: "90" })], packs, { append: true });
    expect(exact.map((l) => [l.unit_code, l.quantity])).toEqual([
      ["PCS", "125"],
      ["MTR", "90"],
    ]);
    const atEnd = expandOrderPacks([item({ quantity: "100" }), item({ product_id: "x", unit_code: "PCS" })], packs, { append: true });
    expect(atEnd.map((l) => [l.unit_code, l.quantity])).toEqual([
      ["MTR", "10"],
      ["PCS", "125"],
      ["ROL", "1"],
    ]);
  });

  it("lines going to different places keep their own coil lines", () => {
    const out = expandOrderPacks([item({ quantity: "100" }), item({ quantity: "100", ship_to_state: "29" })], packs);
    expect(out.map((l) => [l.unit_code, l.quantity, l.ship_to_state])).toEqual([
      ["ROL", "1", null],
      ["MTR", "10", null],
      ["ROL", "1", "29"],
      ["MTR", "10", "29"],
    ]);
  });
});

describe("splitBillPacks (an order line in metres billed with full coils first)", () => {
  const maharashtra: BillContext = { business: { gst_scheme: "regular", gstin: "27AABCP1234M1ZC", round_off_enabled: true }, outlet: { gstin: null, state_code: "27" } };

  it("invoice 1 of D12: 40 bags, 1 coil + 35 m, 2 Sky Blue, 10 putty = taxable ₹31,580, ₹37,264", () => {
    const orderLines = [
      { line_no: 1, product_id: "cement", description: "Cement OPC 53", hsn_code: "2523", quantity: "60", unit_code: "PCS", unit_price_paise: 310_00, price_includes_tax: false, gst_rate: 18 },
      { line_no: 2, product_id: WIRE, description: "House wire 1.5 sq mm", hsn_code: "8544", quantity: "125", unit_code: "MTR", unit_price_paise: 22_00, price_includes_tax: false, gst_rate: 18 },
      { line_no: 3, product_id: "sky", description: "Sky Blue 20 L", hsn_code: "3209", quantity: "2", unit_code: "PCS", unit_price_paise: 4380_00, price_includes_tax: false, gst_rate: 18 },
      { line_no: 4, product_id: "putty", description: "Wall putty", hsn_code: "3214", quantity: "10", unit_code: "PCS", unit_price_paise: 780_00, price_includes_tax: false, gst_rate: 18 },
    ];
    const lines: BillLine[] = billLines(orderLines, [{ line_no: 1, quantity: "40", unit_price_paise: 310_00 }]).map((l, i) => ({
      ...l,
      meta: { sales_order_id: "o", sales_order_line_id: `line-${i + 1}` },
    }));
    const split = splitBillPacks(lines, packs);
    expect(split.map((l) => [l.quantity, l.unit_code, l.unit_price_paise, (l.meta as { sales_order_line_id: string }).sales_order_line_id])).toEqual([
      ["40", "PCS", 310_00, "line-1"],
      ["1", "ROL", 1850_00, "line-2"],
      ["35", "MTR", 22_00, "line-2"],
      ["2", "PCS", 4380_00, "line-3"],
      ["10", "PCS", 780_00, "line-4"],
    ]);
    const plan = planBill(maharashtra, { supply_kind: "goods", customer_gstin: "27AAKFS2345C1Z9" }, split, 0);
    expect(plan.totals.taxablePaise).toBe(31580_00);
    expect(plan.totals.cgstPaise).toBe(2842_20);
    expect(plan.totals.sgstPaise).toBe(2842_20);
    expect(plan.totals.roundOffPaise).toBe(-40);
    expect(plan.totals.totalPaise).toBe(37264_00);
    // Invoice 2: the 20 bags left = ₹7,316.
    const second = planBill(maharashtra, { supply_kind: "goods", customer_gstin: "27AAKFS2345C1Z9" }, splitBillPacks([{ ...lines[0], quantity: "20" }], packs), 0);
    expect(second.totals.totalPaise).toBe(7316_00);
  });

  it("lines already in coils, custom lines and products without coils are billed as they are", () => {
    const l: BillLine = { product_id: WIRE, description: "House wire (Coil of 90 mtr)", hsn_code: null, quantity: "1", unit_code: "ROL", unit_price_paise: 1850_00, price_includes_tax: false, gst_rate: 18 };
    expect(splitBillPacks([l, { ...l, product_id: null, unit_code: "MTR", quantity: "200" }, { ...l, product_id: "other", unit_code: "MTR", quantity: "200" }], packs)).toHaveLength(3);
  });
});

describe("packStock (the open coil)", () => {
  it("772 m = 8 coils + 52 m; after 1 coil + 35 m, 647 m = 7 coils + 17 m", () => {
    expect(packStock(772, "MTR", [coil])).toBe("8 coils + 52 mtr");
    expect(packStock(647, "MTR", [coil])).toBe("7 coils + 17 mtr");
    expect(packStock(90, "MTR", [coil])).toBe("1 coil");
    expect(packStock(17, "MTR", [coil])).toBe("17 mtr");
    expect(packStock(0, "MTR", [coil])).toBeNull();
    expect(packStock(30, "PCS", [{ unitCode: "BOX", factor: 12 }])).toBe("2 boxes + 6 pieces");
    expect(packStock(30, "PCS", [])).toBeNull();
  });
});
