import { describe, expect, it } from "vitest";
import { buildDaySheet, daySheetColumn } from "./day-sheet";

describe("C21 day sheet", () => {
  it("croissants: 60 made, 56 sold, 4 to staff, 0 left; loaves carried forward", () => {
    const day = [
      { product_id: "croissant", movement_type: "production", quantity_delta: "60" },
      { product_id: "croissant", movement_type: "sale", quantity_delta: "-50" },
      { product_id: "croissant", movement_type: "sale", quantity_delta: "-6" },
      { product_id: "croissant", movement_type: "staff_meal", quantity_delta: "-4" },
      { product_id: "loaf", movement_type: "production", quantity_delta: "30" },
      { product_id: "loaf", movement_type: "sale", quantity_delta: "-22" },
      { product_id: "loaf", movement_type: "transfer_out", quantity_delta: "-6" },
    ];
    const after = [{ product_id: "loaf", movement_type: "sale", quantity_delta: "-1" }]; // next morning
    const rows = buildDaySheet({ productIds: ["croissant", "loaf"], day, after, closingNow: new Map([["croissant", 0], ["loaf", 1]]) });
    const c = rows[0];
    expect([c.opening, c.made, c.sold, c.staff, c.wasted, c.closing].map(String)).toEqual(["0", "60", "56", "4", "0", "0"]);
    const l = rows[1];
    expect([l.opening, l.made, l.sold, l.other, l.closing].map(String)).toEqual(["0", "30", "22", "-6", "2"]);
  });

  it("puts each movement in its column", () => {
    expect(daySheetColumn("production")).toBe("made");
    expect(daySheetColumn("sale_cancel")).toBe("sold");
    expect(daySheetColumn("wastage")).toBe("wasted");
    expect(daySheetColumn("production_use")).toBe("other");
  });
});

describe("D29 day sheet: transfers, used to make and the missing croissant", () => {
  it("146 made = 70 sold + 3 staff + 60 sent + 1 short at count + 12 left (A)", () => {
    const day = [
      { product_id: "c", movement_type: "production", quantity_delta: "150" },
      { product_id: "c", movement_type: "wastage", quantity_delta: "-4" },
      { product_id: "c", movement_type: "transfer_out", quantity_delta: "-60" },
      { product_id: "c", movement_type: "sale", quantity_delta: "-70" },
      { product_id: "c", movement_type: "staff_meal", quantity_delta: "-3" },
      { product_id: "c", movement_type: "adjustment", quantity_delta: "-1", reason: "recount", source_table: "stock_counts" },
    ];
    const [r] = buildDaySheet({ productIds: ["c"], day, after: [], closingNow: new Map([["c", 12]]) });
    expect([r.made, r.wasted, r.sold, r.staff, r.moved, r.used, r.short, r.rest, r.closing].map(String)).toEqual(["150", "4", "70", "3", "-60", "0", "1", "0", "12"]);
    expect(String(r.other)).toBe("-61");
  });

  it("19 day-old croissants used in almond croissants are 'used to make'", () => {
    const day = [{ product_id: "c", movement_type: "production_use", quantity_delta: "-19" }];
    const [r] = buildDaySheet({ productIds: ["c"], day, after: [], closingNow: new Map([["c", 0]]) });
    expect(String(r.used)).toBe("19");
    expect(String(r.opening)).toBe("19");
  });
});
