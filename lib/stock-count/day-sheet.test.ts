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
