import { describe, expect, it } from "vitest";
import { Decimal } from "@/lib/money";
import {
  countPayloadItems,
  countReasonParts,
  countVariance,
  effectiveReason,
  filterCountRows,
  formatVariance,
  isInvalidCount,
  parseCounted,
  summariseCount,
  varianceValuePaise,
  type CountRowState,
} from "./count";

describe("parseCounted", () => {
  it("takes 0 or more with up to 3 decimals", () => {
    expect(parseCounted("0")?.toString()).toBe("0");
    expect(parseCounted(" 1.250 ")?.toString()).toBe("1.25");
    expect(parseCounted("12.")?.toString()).toBe("12");
    expect(parseCounted("1,200")?.toString()).toBe("1200");
    expect(parseCounted("")).toBeNull();
    expect(parseCounted("-1")).toBeNull();
    expect(parseCounted("1.2345")).toBeNull();
    expect(parseCounted("abc")).toBeNull();
  });

  it("marks only typed garbage as invalid", () => {
    expect(isInvalidCount("")).toBe(false);
    expect(isInvalidCount("  ")).toBe(false);
    expect(isInvalidCount("2.5")).toBe(false);
    expect(isInvalidCount("2..5")).toBe(true);
  });
});

describe("variance and reason", () => {
  it("is counted minus stock, with kg decimals exact", () => {
    expect(countVariance("1.6", "2.8")?.toString()).toBe("-1.2");
    expect(countVariance("7", 5)?.toString()).toBe("2");
    expect(countVariance("", 5)).toBeNull();
  });

  it("a surplus or a match is always a count difference", () => {
    expect(effectiveReason(new Decimal(-2), "wasted")).toBe("wasted");
    expect(effectiveReason(new Decimal(2), "wasted")).toBe("recount");
    expect(effectiveReason(new Decimal(0), "staff_meal")).toBe("recount");
    expect(effectiveReason(null, "staff_meal")).toBe("recount");
  });

  it("values the difference at the purchase price (C12: 1.2 kg chicken short at ₹220/kg = −₹264)", () => {
    expect(varianceValuePaise(countVariance("1.6", "2.8"), 220_00)).toBe(-264_00);
    expect(varianceValuePaise(new Decimal("0.333"), 100)).toBe(33);
    expect(varianceValuePaise(new Decimal(1), null)).toBeNull();
  });

  it("formats with a sign", () => {
    expect(formatVariance(new Decimal("-1.25"))).toBe("−1.25");
    expect(formatVariance(new Decimal(3))).toBe("+3");
    expect(formatVariance(new Decimal(0))).toBe("0");
    expect(formatVariance(null)).toBe("");
  });
});

describe("C21 bakery night count", () => {
  const rows: CountRowState[] = [
    { productId: "croissant", stock: "4", costPaise: 18_00, counted: "0", reason: "staff_meal" },
    { productId: "puff", stock: "2", costPaise: 12_00, counted: "0", reason: "wasted" },
    { productId: "pastry", stock: "3", costPaise: 30_00, counted: "0", reason: "wasted" },
    { productId: "loaf", stock: "2", costPaise: 25_00, counted: "2", reason: "wasted" },
    { productId: "cookies", stock: "5", costPaise: 4_00, counted: "6", reason: "wasted" },
    { productId: "untouched", stock: "9", costPaise: 1_00, counted: "", reason: "wasted" },
  ];

  it("sums the differences by reason", () => {
    const s = summariseCount(rows);
    expect(s).toMatchObject({ counted: 5, differing: 4, invalid: 0 });
    expect(s.lossByReason).toEqual({ staff_meal: 72_00, wasted: 24_00 + 90_00 });
    expect(s.gainPaise).toBe(4_00);
    expect(s.valuePaise).toBe(-72_00 - 114_00 + 4_00);
  });

  it("sends only the typed rows, with the reason the database will store", () => {
    expect(countPayloadItems(rows)).toEqual([
      { product_id: "croissant", counted: "0", reason: "staff_meal" },
      { product_id: "puff", counted: "0", reason: "wasted" },
      { product_id: "pastry", counted: "0", reason: "wasted" },
      { product_id: "loaf", counted: "2", reason: "recount" },
      { product_id: "cookies", counted: "6", reason: "recount" },
    ]);
  });

  it("counts invalid rows apart and never sends them", () => {
    const s = summariseCount([...rows, { productId: "bad", stock: "1", costPaise: null, counted: "1..", reason: "recount" }]);
    expect(s.invalid).toBe(1);
    expect(countPayloadItems([{ productId: "bad", stock: "1", costPaise: null, counted: "x", reason: "recount" }])).toEqual([]);
  });

  it("D25: sends when each row was counted, so sales during the count are not taken as missing", () => {
    const at = "2026-12-21T03:45:00.000Z";
    expect(countPayloadItems([{ productId: "oil", stock: "64", costPaise: 128_00, counted: "63", reason: "recount", countedAt: at }])).toEqual([
      { product_id: "oil", counted: "63", reason: "recount", counted_at: at },
    ]);
  });
});

describe("filterCountRows", () => {
  const rows = [
    { name: "Maggi 70 g", sku: "MG70", barcode: "8901058000017", categoryId: "noodles" },
    { name: "Maggi masala 4-pack", sku: "MG4", barcode: "8901058000024", categoryId: "noodles" },
    { name: "Amul butter", sku: null, barcode: "8901262010016", categoryId: "dairy" },
  ];

  it("finds by name, SKU or barcode, inside a category", () => {
    expect(filterCountRows(rows, { query: "maggi", categoryId: null })).toHaveLength(2);
    expect(filterCountRows(rows, { query: "", categoryId: "dairy" }).map((r) => r.name)).toEqual(["Amul butter"]);
    expect(filterCountRows(rows, { query: "butter", categoryId: "noodles" })).toHaveLength(0);
  });

  it("an exact barcode or SKU (a scan) returns only that item", () => {
    expect(filterCountRows(rows, { query: "8901058000017", categoryId: null }).map((r) => r.name)).toEqual(["Maggi 70 g"]);
    expect(filterCountRows(rows, { query: "mg4", categoryId: null }).map((r) => r.name)).toEqual(["Maggi masala 4-pack"]);
  });
});

describe("countReasonParts (the saved count sheet, D25)", () => {
  const show = (l: Parameters<typeof countReasonParts>[0]) => countReasonParts(l).map((p) => `${p.reason} ${p.qty.toString()}`);
  it("a shortfall that all went to a bin is not a count difference", () => {
    expect(show({ variance: "-32", reason: "recount", damaged_qty: "32" })).toEqual(["damage -32"]);
    expect(show({ variance: "-4", reason: "recount", expired_qty: "4" })).toEqual(["expired -4"]);
  });
  it("what is still missing keeps the row's reason", () => {
    expect(show({ variance: "-38", reason: "recount", damaged_qty: "32" })).toEqual(["damage -32", "recount -6"]);
    expect(show({ variance: "-1.9", reason: "theft" })).toEqual(["theft -1.9"]);
  });
  it("a surplus or an unknown reason is a count difference", () => {
    expect(show({ variance: "2", reason: null })).toEqual(["recount 2"]);
  });
});
