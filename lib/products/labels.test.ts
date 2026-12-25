import { describe, expect, it } from "vitest";
import {
  DEFAULT_LABEL_OPTIONS,
  DEFAULT_LABEL_SIZE,
  LABEL_SIZES,
  MAX_LABEL_PRODUCTS,
  MAX_LABEL_QTY,
  labelMoney,
  labelPrices,
  labelPrintHref,
  labelSize,
  labelsForQuantity,
  paginateLabels,
  parseLabelItems,
  parseLabelOptions,
  serializeLabelItems,
  serializeLabelOptions,
  sheetOrigin,
  slotPosition,
  totalLabels,
} from "./labels";

const A = "11111111-1111-4111-8111-111111111111";
const B = "22222222-2222-4222-8222-222222222222";

describe("label sizes and sheets", () => {
  it("falls back to the 100 × 12 mm jewellery tag, the first and default size", () => {
    expect(LABEL_SIZES[0].id).toBe(DEFAULT_LABEL_SIZE);
    expect(labelSize("nope").id).toBe("100x12");
    expect(labelSize(undefined).id).toBe("100x12");
  });

  it("lays the jewellery tag out to the shop's spec: 2.5 + 25 + 3 + 33.5 mm, then a 36 mm blank tail", () => {
    const tag = labelSize("100x12");
    expect([tag.width, tag.height, tag.sheet]).toEqual([100, 12, null]);
    const s = tag.strip!;
    expect(tag.width - (s.margin + s.textWidth + s.gap + s.barcodeWidth)).toBeCloseTo(36);
    // An EAN-13 (95 modules) fills the 33.5 mm exactly: the widest module is not the limit.
    expect(tag.module * 95).toBeGreaterThanOrEqual(s.barcodeWidth);
    expect(paginateLabels(["a", "b"], tag).map((p) => p.length)).toEqual([1, 1]);
    expect(LABEL_SIZES.filter((x) => x.strip).map((x) => x.id)).toEqual(["100x12"]);
  });

  it("centres the 65-sticker sheet like standard 38.1 × 21.2 mm sheets", () => {
    const size = labelSize("a4-65");
    expect(sheetOrigin(size)).toEqual({ left: 4.75, top: 10.7 });
    // last sticker: column 5, row 13
    expect(slotPosition(size, 64)).toEqual({ left: 167.15, top: 265.1 });
    const last = slotPosition(size, 64);
    expect(last.left + size.width).toBeLessThanOrEqual(210);
    expect(last.top + size.height).toBeLessThanOrEqual(297);
  });

  it("centres the 24-sticker sheet", () => {
    const size = labelSize("a4-24");
    expect(sheetOrigin(size)).toEqual({ left: 7.25, top: 12.9 });
  });

  it("puts one label per page on a roll and fills sheets after the skipped stickers", () => {
    expect(paginateLabels(["a", "b", "c"], labelSize("50x25")).map((p) => p.length)).toEqual([1, 1, 1]);

    const sheet = labelSize("a4-24");
    const pages = paginateLabels(Array.from({ length: 30 }, (_, i) => i), sheet, 5);
    expect(pages).toHaveLength(2);
    expect(pages[0][0]).toEqual({ slot: 5, label: 0 });
    expect(pages[0]).toHaveLength(19);
    expect(pages[1][0]).toEqual({ slot: 0, label: 19 });
    expect(pages[1]).toHaveLength(11);
  });

  it("ignores skip on a roll and caps it on a sheet", () => {
    expect(paginateLabels(["a"], labelSize("38x25"), 4)[0][0].slot).toBe(0);
    expect(paginateLabels(["a"], labelSize("a4-24"), 99)[0][0].slot).toBe(23);
  });
});

describe("label options", () => {
  it("round-trips through the URL", () => {
    expect(parseLabelOptions(undefined)).toEqual(DEFAULT_LABEL_OPTIONS);
    expect(parseLabelOptions("price")).toEqual({ shop: false, price: true, mrp: false });
    expect(parseLabelOptions("none")).toEqual({ shop: false, price: false, mrp: false });
    expect(serializeLabelOptions({ shop: true, price: false, mrp: true })).toBe("shop,mrp");
    expect(serializeLabelOptions({ shop: false, price: false, mrp: false })).toBe("none");
  });
});

describe("label prices", () => {
  const product = { sale_price_paise: 9900, price_includes_tax: true, mrp_paise: 12000 };

  it("prints short rupee amounts", () => {
    expect(labelMoney(125000)).toBe("₹1,250");
    expect(labelMoney(9950)).toBe("₹99.50");
    expect(labelMoney(5)).toBe("₹0.05");
  });

  it("shows MRP and price", () => {
    expect(labelPrices(product, DEFAULT_LABEL_OPTIONS, true)).toEqual({ mrp: "₹120", price: "₹99", plusGst: false });
  });

  it("shows only MRP when the price is the same", () => {
    expect(labelPrices({ ...product, sale_price_paise: 12000 }, DEFAULT_LABEL_OPTIONS, true)).toEqual({ mrp: "₹120", price: null, plusGst: false });
  });

  it("skips a missing MRP and marks prices before tax", () => {
    expect(labelPrices({ sale_price_paise: 50000, price_includes_tax: false, mrp_paise: null }, DEFAULT_LABEL_OPTIONS, true)).toEqual({
      mrp: null,
      price: "₹500",
      plusGst: true,
    });
    // no GST for a composition or unregistered business
    expect(labelPrices({ sale_price_paise: 50000, price_includes_tax: false, mrp_paise: null }, DEFAULT_LABEL_OPTIONS, false).plusGst).toBe(false);
  });

  it("follows the options", () => {
    expect(labelPrices(product, { shop: true, price: false, mrp: false }, true)).toEqual({ mrp: null, price: null, plusGst: false });
  });
});

describe("label items in the URL", () => {
  it("parses ids and quantities, adds up repeats and drops junk", () => {
    expect(parseLabelItems(`${A}:3,${B},junk:2,${A}:2,${B}:0,${B}:x`)).toEqual([
      { id: A, qty: 5 },
      { id: B, qty: 1 },
    ]);
    expect(parseLabelItems("")).toEqual([]);
    expect(parseLabelItems(undefined)).toEqual([]);
  });

  it("caps quantities and the number of products", () => {
    expect(parseLabelItems(`${A}:5000`)).toEqual([{ id: A, qty: MAX_LABEL_QTY }]);
    const many = Array.from({ length: MAX_LABEL_PRODUCTS + 5 }, (_, i) => `${String(i).padStart(8, "0")}-1111-4111-8111-111111111111:1`).join(",");
    expect(parseLabelItems(many)).toHaveLength(MAX_LABEL_PRODUCTS);
  });

  it("round-trips and counts", () => {
    const items = [
      { id: A, qty: 2 },
      { id: B, qty: 10 },
    ];
    expect(parseLabelItems(serializeLabelItems(items))).toEqual(items);
    expect(totalLabels(items)).toBe(12);
  });

  it("builds the print link", () => {
    const href = labelPrintHref({ items: [{ id: A, qty: 2 }], size: "a4-65", options: DEFAULT_LABEL_OPTIONS, skip: 3 });
    const url = new URL(href, "https://sethly.in");
    expect(url.pathname).toBe("/app/products/labels/print");
    expect(url.searchParams.get("size")).toBe("a4-65");
    expect(url.searchParams.get("show")).toBe("shop,price,mrp");
    expect(url.searchParams.get("skip")).toBe("3");
    expect(parseLabelItems(url.searchParams.get("items"))).toEqual([{ id: A, qty: 2 }]);
    // skip only means something on a sheet
    expect(labelPrintHref({ items: [], size: "50x25", options: DEFAULT_LABEL_OPTIONS, skip: 3 })).not.toContain("skip=");
  });

  it("prints one label per piece received", () => {
    expect(labelsForQuantity(12)).toBe(12);
    expect(labelsForQuantity(2.5)).toBe(1);
    expect(labelsForQuantity(0)).toBe(1);
    expect(labelsForQuantity(100000)).toBe(MAX_LABEL_QTY);
  });
});
