import { describe, expect, it } from "vitest";
import { emptyCart } from "@/lib/pos/cart";
import { buildCatalogIndex } from "@/lib/pos/search";
import type { CartLine, CatalogProduct } from "@/lib/pos/types";
import { computeOrderBill, type BillItem } from "@/lib/restaurant/bill";
import type { OrderItemRow } from "@/lib/restaurant/types";
import {
  isWeighed,
  mrpNote,
  parseShelfQuantity,
  posCartToShelf,
  quantityWithUnit,
  scannedShelfProduct,
  searchShelf,
  shelfLineFor,
  shelfLines,
  shelfPriceLabel,
  shelfQuantityOnOrder,
  shelfStockProblem,
  weightPresets,
} from "./shelf";

function product(over: Partial<CatalogProduct> = {}): CatalogProduct {
  return {
    id: "p-cola",
    name: "Cola 300 ml can",
    sku: "COLA300",
    barcode: "8901234567890",
    hsn_code: "2202",
    unit_code: "PCS",
    allow_decimal: false,
    gst_rate: 40,
    cess_rate: 0,
    sale_price_paise: 45_00,
    price_includes_tax: true,
    track_inventory: true,
    stock: 24,
    mrp_paise: 45_00,
    ...over,
  };
}

const cola = product();
const bread = product({ id: "p-bread", name: "Brown bread loaf", sku: "BRD", barcode: "8900000000017", hsn_code: "1905", gst_rate: 0, sale_price_paise: 60_00, mrp_paise: null, stock: 3 });
const katli = product({ id: "p-katli", name: "Kaju katli", sku: "KK", barcode: null, unit_code: "KGS", allow_decimal: true, gst_rate: 5, sale_price_paise: 1200_00, mrp_paise: null, stock: 5 });
const index = buildCatalogIndex([cola, bread, katli]);

let seq = 0;
function line(over: Partial<OrderItemRow> = {}): OrderItemRow {
  seq += 1;
  return {
    id: `i${seq}`,
    order_id: "o1",
    business_id: "b1",
    outlet_id: "out1",
    product_id: "p-cola",
    name: "Cola 300 ml can",
    variant_label: null,
    unit_price_paise: 45_00,
    price_includes_tax: true,
    gst_rate: 40,
    cess_rate: 0,
    hsn_code: "2202",
    unit_code: "PCS",
    quantity: 1,
    modifiers: [],
    note: null,
    station_id: null,
    status: "served",
    kot_id: null,
    bill_no: 1,
    is_comp: false,
    comp_reason: null,
    void_reason: null,
    voided_by: null,
    voided_at: null,
    sent_at: null,
    ready_at: null,
    served_at: "2026-12-19T10:00:00.000Z",
    client_uuid: null,
    created_by: null,
    created_at: "2026-12-19T10:00:00.000Z",
    updated_at: "2026-12-19T10:00:00.000Z",
    is_shelf: true,
    ...over,
  };
}

describe("finding shelf goods on the order screen", () => {
  it("searches by name, SKU or barcode, and only while something is typed", () => {
    expect(searchShelf(index, "")).toEqual([]);
    expect(searchShelf(index, "cola").map((p) => p.id)).toEqual(["p-cola"]);
    expect(searchShelf(index, "brd").map((p) => p.id)).toEqual(["p-bread"]);
  });

  it("a scan adds exactly the item with that barcode or SKU, never a name guess", () => {
    expect(scannedShelfProduct(index, "8901234567890")).toBe(cola);
    expect(scannedShelfProduct(index, " kk ")).toBe(katli);
    expect(scannedShelfProduct(index, "Cola")).toBeNull();
    expect(scannedShelfProduct(index, "8901234")).toBeNull();
  });

  it("weighed items ask for the weight and show the price per kg", () => {
    expect(isWeighed(katli)).toBe(true);
    expect(isWeighed(cola)).toBe(false);
    expect(shelfPriceLabel(katli)).toBe("₹1,200 per kg");
    expect(shelfPriceLabel(cola)).toBe("₹45");
    expect(quantityWithUnit("0.750", "KGS")).toBe("0.75 kg");
    expect(weightPresets("KGS")).toEqual(["0.25", "0.5", "0.75", "1"]);
    expect(weightPresets("PCS")).toEqual(["1", "2", "5"]);
  });

  it("checks typed quantities like the POS", () => {
    expect(parseShelfQuantity("0.750", true)).toEqual({ ok: true, quantity: "0.75" });
    expect(parseShelfQuantity("1.5", false)).toEqual({ ok: false, error: "This item is sold in whole units only" });
    expect(parseShelfQuantity("0.0001", true).ok).toBe(false);
    expect(parseShelfQuantity("", true).ok).toBe(false);
    expect(parseShelfQuantity("10000", false)).toEqual({ ok: false, error: "Quantity can be at most 9999" });
  });

  it("shows the MRP, and warns when the price is above it", () => {
    expect(mrpNote(45_00, 45_00)).toBeNull();
    expect(mrpNote(40_00, 45_00)).toEqual({ above: false, text: "MRP ₹45" });
    expect(mrpNote(50_00, 45_00)).toEqual({ above: true, text: "Above MRP ₹45" });
    expect(mrpNote(50_00, null)).toBeNull();
  });

  it("never lets more go on the order than the outlet has, unless the shop allows it", () => {
    expect(shelfStockProblem(bread, 3, false)).toBeNull();
    expect(shelfStockProblem(bread, 4, false)).toBe('Only 3 pcs of "Brown bread loaf" in stock');
    expect(shelfStockProblem({ ...bread, stock: 0 }, 1, false)).toBe('"Brown bread loaf" is out of stock');
    expect(shelfStockProblem(bread, 40, true)).toBeNull();
    expect(shelfStockProblem({ ...bread, stock: null }, 40, false)).toBeNull();
    expect(shelfStockProblem({ ...bread, track_inventory: false }, 40, false)).toBeNull();
    expect(shelfStockProblem(katli, 5.25, false)).toBe('Only 5 kg of "Kaju katli" in stock');
  });
});

describe("shelf lines on an order", () => {
  it("another tap goes onto the plain bill-1 line of the same product", () => {
    const plain = line({ id: "plain" });
    const items = [
      line({ id: "dish", is_shelf: false, status: "sent" }),
      line({ id: "free", is_comp: true }),
      line({ id: "bill2", bill_no: 2 }),
      line({ id: "gone", status: "void" }),
      plain,
    ];
    expect(shelfLineFor(items, "p-cola")?.id).toBe("plain");
    expect(shelfLineFor(items, "p-bread")).toBeNull();
    expect(shelfLines(items).map((i) => i.id)).toEqual(["free", "bill2", "plain"]);
    expect(shelfQuantityOnOrder([line({ quantity: 2 }), line({ quantity: 0.5, product_id: "p-cola" }), line({ status: "void", quantity: 9 })], "p-cola")).toBe(2.5);
  });

  it("a Coke served at the table does not take the cans brought to the counter later (D01)", () => {
    const served = line({ id: "served", restaurant_service: true });
    // The guest's Coke from the KOT: a later scan starts its own line.
    expect(shelfLineFor([served], "p-cola")).toBeNull();
    // The line just added (served by the outlet's default) takes the second scan: 2 cans, 1 tap to "Take away".
    const fresh = line({ id: "fresh", restaurant_service: true });
    expect(shelfLineFor([served, fresh], "p-cola", "fresh")?.id).toBe("fresh");
    // A take-away line always takes more.
    const away = line({ id: "away", restaurant_service: false });
    expect(shelfLineFor([served, away], "p-cola")?.id).toBe("away");
  });
});

describe("one bill for table food and shelf goods (C17)", () => {
  it("food at 5%, bread nil, cola at 40%: each line keeps its own rate and HSN, one total", () => {
    const base = { variant_label: null, cess_rate: 0, modifiers: [], bill_no: 1, is_comp: false };
    const items: BillItem[] = [
      { ...base, id: "a", product_id: "cap", name: "Cappuccino", unit_price_paise: 190_00, price_includes_tax: false, gst_rate: 5, hsn_code: "996331", unit_code: "NOS", quantity: 2, status: "sent" },
      { ...base, id: "b", product_id: "puff", name: "Veg puff", unit_price_paise: 60_00, price_includes_tax: false, gst_rate: 5, hsn_code: "996331", unit_code: "NOS", quantity: 1, status: "ready" },
      { ...base, id: "c", product_id: "p-bread", name: "Brown bread loaf", unit_price_paise: 60_00, price_includes_tax: true, gst_rate: 0, hsn_code: "1905", unit_code: "PCS", quantity: 1, status: "served", is_shelf: true },
      { ...base, id: "d", product_id: "p-cola", name: "Cola", unit_price_paise: 45_00, price_includes_tax: true, gst_rate: 40, hsn_code: "2202", unit_code: "PCS", quantity: 2, status: "served", is_shelf: true },
    ];
    const bill = computeOrderBill(items, { chargeTax: true, roundOff: true, serviceChargePercent: 10 });
    expect(bill.lines.map((l) => [l.hsn_code, l.gst_rate])).toEqual([
      ["996331", 5],
      ["996331", 5],
      ["1905", 0],
      ["2202", 40],
      ["996331", 5],
    ]);
    // Service charge on the food only: 10% of ₹440.
    expect(bill.serviceChargePaise).toBe(44_00);
    // 440 + 22 GST + 44 service + 2.20 GST + 60 + 90 = 658.20 → 658.
    expect(bill.totals.totalPaise).toBe(658_00);
    const byRate = Object.fromEntries(bill.computed.lines.map((l, i) => [i, l.cgstPaise + l.sgstPaise]));
    expect(byRate[0] + byRate[1]).toBe(22_00);
    expect(byRate[2]).toBe(0);
    // ₹90 of cola at 40 %: CGST = SGST = 12.86 (each half backed out of the price).
    expect(byRate[3]).toBe(25_72);
  });
});

describe("the POS bill onto a table's order", () => {
  const cartLine = (over: Partial<CartLine> = {}): CartLine => ({
    key: "p-cola",
    productId: "p-cola",
    name: "Cola",
    sku: null,
    barcode: null,
    hsnCode: "2202",
    unitCode: "PCS",
    allowDecimal: false,
    gstRate: 40,
    cessRate: 0,
    listPricePaise: 45_00,
    unitPricePaise: 45_00,
    priceIncludesTax: true,
    trackInventory: true,
    stock: 10,
    quantity: "2",
    discount: { kind: "amount", paise: 0 },
    ...over,
  });
  const cart = (lines: CartLine[]) => ({ ...emptyCart("1b9f4c2e-6f1d-4a57-9d55-2f0d3c7a1e11"), lines });

  it("moves products at their list price", () => {
    expect(posCartToShelf(cart([cartLine(), cartLine({ key: "k", productId: "p-katli", quantity: "0.750" })]))).toEqual({
      ok: true,
      lines: [
        { product_id: "p-cola", quantity: "2" },
        { product_id: "p-katli", quantity: "0.750" },
      ],
    });
  });

  it("says what to fix first: an empty bill, a manual item, a changed price or a discount", () => {
    expect(posCartToShelf(cart([]))).toEqual({ ok: false, error: "Add items to the bill first" });
    expect(posCartToShelf(cart([cartLine({ productId: null, name: "Gift wrap" })])).ok).toBe(false);
    expect(posCartToShelf(cart([cartLine({ unitPricePaise: 40_00 })]))).toMatchObject({ ok: false, error: expect.stringMatching(/price of "Cola" was changed/) });
    expect(posCartToShelf(cart([cartLine({ discount: { kind: "percent", percent: 10 } })]))).toMatchObject({ ok: false, error: expect.stringMatching(/discount on "Cola"/) });
    expect(posCartToShelf({ ...cart([cartLine()]), billDiscount: { kind: "amount", paise: 500 } })).toMatchObject({ ok: false, error: expect.stringMatching(/bill discount/) });
  });
});
